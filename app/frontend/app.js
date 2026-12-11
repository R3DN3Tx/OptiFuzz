"use strict";

// `let`, not `const` -- render() below temporarily repoints this at an
// offscreen scratch element while building a new page, then back at the
// real one. Every render*/build* function appends into whatever `app`
// currently is, transparently either way.
let app = document.getElementById("app");
const breadcrumb = document.getElementById("breadcrumb");
// The scrolling element -- header lives entirely outside this (a plain,
// non-scrolling flex row above it, see index.html/styles.css), so this is
// what actually scrolls now, not window/document.
const scrollArea = document.getElementById("scroll-area");

let currentStream = null;
let currentResultsPoll = null;
let currentJobsTicker = null;

// ---- Per-tab scroll memory -----------------------------------------------
// render() clears #app and rebuilds it on every route change (including
// switching JOBS/RESULTS/TREE); while #app is briefly empty, the browser
// clamps #scroll-area's scroll position to whatever's scrollable at that
// instant (effectively 0), so without this every tab switch reset scroll
// to the top instead of returning to where that specific tab was left.
// Keyed by route (JOBS/RESULTS/TREE of the same target are three distinct
// keys, each remembering its own position), not by DOM node, since the
// whole subtree is torn down and rebuilt every time anyway.
const scrollPositions = new Map();
let currentRouteKey = null;
scrollArea.addEventListener("scroll", () => {
    if (currentRouteKey) scrollPositions.set(currentRouteKey, scrollArea.scrollTop);
});

// ---- NEW-badge watermark (Results tab) -----------------------------------
// Explicit request (2026-09-26): NEW must stay visible for the whole time
// the pentester is actually looking at Results, and only clear once they've
// left and come back -- so returning shows exactly what's new SINCE that
// last visit, not a flash that's already gone before it can be read.
// Marking seen now happens on LEAVING Results (render() below, right where
// it already tears down the outgoing route), not on entering it -- the
// opposite of when this used to fire. {projectId, targetId} while the
// Results tab is the one currently mounted, else null.
let activeResultsView = null;
// Set by the Results view while it is mounted: re-paints its visible window
// once render() has restored the real scroll position after a swap.
let resultsRepaint = null;
// Set by the Results view while mounted: scrolls to a given path and expands
// exactly its own direct children (see goToResultsAndReveal below).
let resultsReveal = null;
// One-shot "jump to this path in Results" request, consumed by render()'s
// own tail the next time it lands on this exact project+target's Results
// tab -- set by goToResultsAndReveal(), e.g. clicking a Results count in a
// JOBS/TREE Fuzzed-history panel (explicit request).
let pendingResultsReveal = null;
function goToResultsAndReveal(projectId, targetId, path) {
    pendingResultsReveal = { projectId, targetId, path };
    location.hash = `#/projects/${projectId}/targets/${targetId}/results`;
}


// "200, 3**" -> ["200", "3**"]: status codes, "*" standing for any one digit. Anything else is ignored.
function parseStatusFilter(text) {
    return [...new Set(String(text || "").split(",").map((s) => s.trim()).filter((s) => /^[\d*]+$/.test(s)))];
}

// ---- Collapsed-group memory (Results/TREE "hide children" arrow) --------
// Same reasoning and lifetime as scrollPositions above: render() tears down
// and rebuilds Results/TREE's whole subtree on every tab switch, so a Set
// declared fresh inside renderWorkspace()/renderTreeSection() forgot every
// collapsed group the moment you left the tab. Keyed by section+target (not
// by DOM node, for the same reason as scrollPositions), one Set per
// section -- getCollapsedSet() returns the SAME Set object across
// re-renders for a given key, so add()/delete() calls on it already persist
// in-session with no separate save step needed.
//
// Also backed by the backend ui-prefs (via toggleCollapsed(), the only place a key
// is ever added/removed -- both call sites go through it instead of mutating
// the Set directly) -- explicit request: this used to only survive
// switching tabs within the same page load, not an app restart. A brand
// new parent (never toggled before, so absent from the persisted list) is
// expanded by default, same as before -- only ever adding a key to this
// list collapses it, so anything not listed stays expanded automatically.
const collapsedGroupsByRoute = new Map();
function getCollapsedSet(routeKey) {
    if (!collapsedGroupsByRoute.has(routeKey)) {
        collapsedGroupsByRoute.set(routeKey, new Set(loadPref(`collapsed:${routeKey}`, [])));
    }
    return collapsedGroupsByRoute.get(routeKey);
}
function toggleCollapsed(routeKey, key) {
    const set = getCollapsedSet(routeKey);
    if (set.has(key)) set.delete(key);
    else set.add(key);
    savePref(`collapsed:${routeKey}`, [...set]);
}

// Collapse every group that has children / expand them all (Results' and TREE's "View" dropdown). Plain
// actions, not toggles: nothing stays pressed.
function collapseAllGroups(routeKey, hierarchy) {
    const set = getCollapsedSet(routeKey);
    if (hierarchy) {
        for (const [key, children] of hierarchy.childrenOf) {
            if (key !== "/" && children.length) set.add(key);
        }
    }
    savePref(`collapsed:${routeKey}`, [...set]);
}
function expandAllGroups(routeKey) {
    const set = getCollapsedSet(routeKey);
    set.clear();
    savePref(`collapsed:${routeKey}`, [...set]);
}
// "View ▾": a dropdown with "Expand all" and "Collapse all". `isOpen`/`onToggle` let the caller keep the open
// state across its own re-renders; each action closes the dropdown.
function buildViewDropdown({ isOpen, onToggle, onExpandAll, onCollapseAll }) {
    const toggleBtn = h("button", { type: "button", class: "filter-chip view-toggle-btn", text: "View ▾" });
    const popup = h("div", { class: "filters-popup view-popup" });
    if (!isOpen) popup.setAttribute("hidden", "hidden");
    const action = (text, run) => h("button", {
        type: "button", class: "filter-chip", text,
        onclick: (e) => { e.stopPropagation(); onToggle(false); run(); },
    });
    popup.appendChild(action("Expand all", onExpandAll));
    popup.appendChild(action("Collapse all", onCollapseAll));
    toggleBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        onToggle(popup.hidden);
    });
    return { element: h("div", { class: "filters-dropdown" }, [toggleBtn, popup]), popup };
}

function routeKeyFor(route) {
    if (route.view === "projects" && route.folderId) return `projects/${route.folderId}`;
    if (route.view === "workspace") return `workspace/${route.projectId}/${route.targetId}/${route.tab}`;
    if (route.view === "targets") return `targets/${route.projectId}`;
    return "projects";
}

// ---- Small persisted-preference helper -------------------------------------
// Per-viewer UI preferences (last wordlist picked, which result/tree groups
// are collapsed, ...) live on the backend (/api/settings/ui-prefs), not in
// localStorage: localStorage is tied to the page origin (port included), so
// a relaunch on another port lost all of them. Loaded once at startup into
// prefsCache (see ensurePrefs), so loadPref() stays synchronous for callers.
let prefsCache = null;
let prefsReady = null;

async function bootPrefs() {
    try {
        prefsCache = await api("/api/settings/ui-prefs");
    } catch (e) {
        prefsCache = {};
        return;
    }
    // One-time move of anything still sitting in this browser's localStorage.
    for (let i = localStorage.length - 1; i >= 0; i--) {
        const storageKey = localStorage.key(i);
        if (!storageKey || !storageKey.startsWith("optifuzz:")) continue;
        const key = storageKey.slice("optifuzz:".length);
        try {
            if (!(key in prefsCache)) {
                const value = JSON.parse(localStorage.getItem(storageKey));
                prefsCache[key] = value;
                await api("/api/settings/ui-prefs", { method: "PUT", body: JSON.stringify({ key, value }) });
            }
            localStorage.removeItem(storageKey);
        } catch (e) { /* keep it in localStorage and try again next launch */ }
    }
}

function ensurePrefs() {
    if (!prefsReady) prefsReady = bootPrefs();
    return prefsReady;
}

function loadPref(key, fallback) {
    if (!prefsCache || !(key in prefsCache)) return fallback;
    return prefsCache[key];
}

function savePref(key, value) {
    if (prefsCache) prefsCache[key] = value;
    api("/api/settings/ui-prefs", { method: "PUT", body: JSON.stringify({ key, value }) })
        .catch(() => { /* best-effort -- the value is still in memory for this session */ });
}

// Coalesces rapid-fire calls (every keystroke) into one, `wait` ms after
// the last one -- used for autosaving New Fuzz's per-target defaults
// (buildNewFuzzForm) so typing in e.g. Extensions doesn't fire a PUT per
// character.
function debounce(fn, wait) {
    let timer = null;
    return (...args) => {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => fn(...args), wait);
    };
}

// ---- Icon set -------------------------------------------------------------
// STANDING RULE, so this doesn't regress again: every icon in the app is one
// of these named constants (an inline SVG, stroke="currentColor"/
// fill="currentColor" so it inherits the button's own color/active-state
// color) -- never a raw emoji character, and never a one-off inline SVG
// string built somewhere else. Toggle-state icons (fuzz launcher, mark
// interesting, add-to-tree) come in an OUTLINE/FILLED pair at the same
// stroke-width (1.4) and a consistent ~2-14 bounding box on the 16x16
// viewBox, so they all read as the same visual weight -- don't add a new
// icon at a different stroke-width or point spread without matching this.
const TRASH_ICON_SVG = '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" '
    + 'stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M2 4h12M5.5 4V2.5a1 1 0 0 1 '
    + '1-1h3a1 1 0 0 1 1 1V4M6.2 7v5M9.8 7v5M3.5 4l.7 8.9a1 1 0 0 0 1 .9h5.6a1 1 0 0 0 1-.9l.7-8.9"/></svg>';
// A small "×" for clearing a search field -- replaces the browser's own
// native search-cancel button (a plain built-in glyph, inconsistent with
// everything else here) wherever a <input type="search"> is built via
// buildSearchInput() below.
const CLOSE_ICON_SVG = '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" '
    + 'stroke-width="1.6" stroke-linecap="round"><path d="M4 4l8 8M12 4l-8 8"/></svg>';
// "Fuzz this path" -- empty/outline by default, fills solid (orange when
// active, via .icon-btn.fuzz-active) once the launcher is open, same
// open/closed language as the star below.
const LIGHTNING_POINTS = "8.7 2 3.2 9.3 6.4 9.3 5.5 14 12.3 6.6 8.9 6.6 8.7 2";
const LIGHTNING_OUTLINE_ICON_SVG = `<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" `
    + `stroke-width="1.4" stroke-linejoin="round"><polygon points="${LIGHTNING_POINTS}"/></svg>`;
const LIGHTNING_FILLED_ICON_SVG = `<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" stroke="currentColor" `
    + `stroke-width="1.4" stroke-linejoin="round"><polygon points="${LIGHTNING_POINTS}"/></svg>`;

// "Add to TREE" -- a real tree silhouette (canopy + trunk), not the
// sitemap/branch glyph this used to be. Outline while not in TREE, filled
// green (.icon-btn.in-tree) once the path has a TREE node.
const TREE_OUTLINE_ICON_SVG = '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" '
    + 'stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">'
    + '<circle cx="8" cy="6" r="4.3"/><path d="M8 10.3V14M5.8 14h4.4"/></svg>';
const TREE_FILLED_ICON_SVG = '<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" stroke="currentColor" '
    + 'stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">'
    + '<circle cx="8" cy="6" r="4.3"/><path d="M8 10.3V14M5.8 14h4.4"/></svg>';

// "Mark interesting" -- outline while unmarked, filled once marked, instead
// of the ☆/⭐ emoji pair.
const STAR_POINTS = "8 2.3 9.6 5.9 13.5 6.4 10.6 9.1 11.3 13 8 11.1 4.7 13 5.4 9.1 2.5 6.4 6.4 5.9 8 2.3";
const STAR_OUTLINE_ICON_SVG = `<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" `
    + `stroke-width="1.4" stroke-linejoin="round"><polygon points="${STAR_POINTS}"/></svg>`;
const STAR_FILLED_ICON_SVG = `<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" stroke="currentColor" `
    + `stroke-width="1.4" stroke-linejoin="round"><polygon points="${STAR_POINTS}"/></svg>`;

// "Choose a folder" (outputs-mirror directory picker) -- always solid/filled
// (colored yellow via CSS, not a toggle pair like the others above), a
// plain folder silhouette.
const FOLDER_ICON_SVG = '<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" stroke="currentColor" '
    + 'stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">'
    + '<path d="M2 4.4a1 1 0 0 1 1-1h3.4a1 1 0 0 1 .8.4l1.3 1.7H13a1 1 0 0 1 1 1v6.1a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V4.4z"/></svg>';

// Gear next to Resume (auto-paused jobs): opens the "repeat the word" option.
const GEAR_ICON_SVG = (() => {
    // 8-tooth cog outline plus a hub hole (a ring of rays alone reads as a sun).
    const points = [];
    for (let i = 0; i < 32; i++) {
        const angle = (Math.PI * i) / 16 - Math.PI / 32;
        const radius = i % 4 < 2 ? 7 : 5.3;
        points.push(`${(8 + radius * Math.cos(angle)).toFixed(2)},${(8 + radius * Math.sin(angle)).toFixed(2)}`);
    }
    return '<svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" '
        + 'stroke-width="1.2" stroke-linejoin="round"><polygon points="' + points.join(" ") + '"/>'
        + '<circle cx="8" cy="8" r="2.2"/></svg>';
})();

// "Raw" column of a job's details: an arrow pointing up and to the right (opens the job's raw .txt).
const ARROW_UP_RIGHT_ICON_SVG = '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" '
    + 'stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M4.5 11.5l7-7M5.8 4.5h5.7v5.7"/></svg>';

// Whether Resume repeats the word that auto-paused a job, remembered per job (default: repeat).
let openResumeMenuId = null;
function resumeRepeatsWord(jobId) {
    try { return localStorage.getItem(`optifuzz.resume-repeat.${jobId}`) !== "0"; } catch (e) { return true; }
}
function setResumeRepeatsWord(jobId, repeat) {
    try {
        if (repeat) localStorage.removeItem(`optifuzz.resume-repeat.${jobId}`);
        else localStorage.setItem(`optifuzz.resume-repeat.${jobId}`, "0");
    } catch (e) { /* storage unavailable: the choice just is not remembered */ }
}

// "Fuzz options" (JOBS row) -- an "i" in a circle, toggling the same
// fuzz-history panel the "Fuzzed" tag opens elsewhere, just for this one
// job. Outline while closed, blue (.job-info-btn.active, matching the
// "Fuzzed" tag's own active color) once open.
const INFO_ICON_SVG = '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" '
    + 'stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">'
    + '<circle cx="8" cy="8" r="6.3"/><line x1="8" y1="7.3" x2="8" y2="11.3"/><circle cx="8" cy="4.9" r="0.15" fill="currentColor"/></svg>';

// Warning triangle for the short messages shown next to a field that was filled in wrong.
const WARNING_ICON_SVG = '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" '
    + 'stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">'
    + '<path d="M8 2.2 14.3 13H1.7L8 2.2z"/><line x1="8" y1="6.3" x2="8" y2="9.3"/>'
    + '<circle cx="8" cy="11.2" r="0.15" fill="currentColor"/></svg>';

// Field warnings: when a field was filled in wrong, the field turns red and a small popover with a warning icon
// and a short message appears right below it (it floats over the page, so nothing moves). Only one is open at
// a time. It goes away, together with the red outline, on the next click anywhere else, on Escape, when the
// field is edited, or when the page is scrolled or resized.
let activeFieldWarning = null;

// Closes the open warning. With `owner` only if it was opened for that field (a field that became valid
// must not close the message of another one).
function clearFieldWarning(owner) {
    const active = activeFieldWarning;
    if (!active || (owner && active.owner !== owner)) return;
    activeFieldWarning = null;
    for (const field of active.marked) field.classList.remove("input-invalid");
    active.popover.remove();
    document.removeEventListener("pointerdown", active.onPointerDown, true);
    document.removeEventListener("keydown", active.onKeyDown, true);
    window.removeEventListener("resize", active.close);
    document.removeEventListener("scroll", active.close, true);
    for (const field of active.marked) field.removeEventListener("input", active.close);
}

// `input`: the field the message is about (it is outlined in red); `also`: other fields outlined with it;
// `outline: false` keeps `input` itself (a button, say) un-outlined; `anchor`: the element the popover sits
// under, when it is not `input`.
function setFieldWarning(input, message, { also = [], outline = true, anchor = null } = {}) {
    clearFieldWarning();
    const marked = outline ? [input, ...also] : also;
    for (const field of marked) field.classList.add("input-invalid");
    const popover = h("div", { class: "field-popover", role: "alert" });
    popover.innerHTML = WARNING_ICON_SVG;
    popover.appendChild(h("span", { text: message }));
    document.body.appendChild(popover);
    const box = (anchor || input).getBoundingClientRect();
    const left = Math.max(8, Math.min(box.left, window.innerWidth - popover.offsetWidth - 8));
    popover.style.left = `${left}px`;
    popover.style.top = `${box.bottom + 6}px`;

    const active = { owner: input, marked, popover };
    active.close = () => clearFieldWarning();
    active.onPointerDown = (event) => { if (!popover.contains(event.target)) clearFieldWarning(); };
    active.onKeyDown = (event) => { if (event.key === "Escape") clearFieldWarning(); };
    activeFieldWarning = active;
    // Listening starts on the next tick so the click that opened the message does not close it at once.
    setTimeout(() => {
        if (activeFieldWarning !== active) return;
        document.addEventListener("pointerdown", active.onPointerDown, true);
        document.addEventListener("keydown", active.onKeyDown, true);
        window.addEventListener("resize", active.close);
        document.addEventListener("scroll", active.close, true);
        for (const field of marked) field.addEventListener("input", active.close);
    }, 0);
    return popover;
}

// A labeled button with one of the inline SVG icons above in front of its
// text, instead of a leading emoji character. `.icon-text-btn` (flex,
// centered) is what actually keeps the icon+text centered as a unit inside
// the button -- plain inline content here left both sitting off-center,
// baseline-aligned against the button's own padding box instead of centered
// in it.
function buildIconTextButton(tag, svgIcon, label, attrs) {
    const mergedAttrs = { ...attrs, class: attrs && attrs.class ? `${attrs.class} icon-text-btn` : "icon-text-btn" };
    const btn = h(tag, mergedAttrs);
    const iconSpan = h("span", { class: "btn-icon" });
    iconSpan.innerHTML = svgIcon;
    btn.appendChild(iconSpan);
    btn.appendChild(document.createTextNode(label));
    return btn;
}

// A <input type="search"> with a custom "×" clear button (CLOSE_ICON_SVG)
// instead of the browser's own native search-cancel button -- that one is
// hidden entirely via CSS (input[type="search"]::-webkit-search-cancel-button)
// since it can't be restyled to match this app's own icon set otherwise.
// Returns {element, input}: `element` is what to append to the DOM,
// `input` is the actual <input> (same object every call site already
// reads .value from / attaches its own "input" listener to).
function buildSearchInput(attrs) {
    const outerAttrs = { ...attrs };
    const wrapClass = outerAttrs.class ? `search-field ${outerAttrs.class}` : "search-field";
    delete outerAttrs.class;
    const input = h("input", { ...outerAttrs, type: "search", class: "search-field-input" });
    const clearBtn = h("button", { type: "button", class: "search-clear-btn", title: "Clear" });
    clearBtn.innerHTML = CLOSE_ICON_SVG;
    clearBtn.hidden = !input.value;
    clearBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        input.value = "";
        input.dispatchEvent(new Event("input", { bubbles: true }));
        clearBtn.hidden = true;
        input.focus();
    });
    input.addEventListener("input", () => { clearBtn.hidden = !input.value; });
    return { element: h("div", { class: wrapClass }, [input, clearBtn]), input };
}

// A header name as the server accepts it (RFC 9110 token; backend/api/schemas.py _HEADER_NAME).
const HEADER_NAME_PATTERN = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;

// One "Name: Value" row of the New Fuzz form, read the way the server will read it. Returns
// { empty: true } for a blank row (ignored), otherwise { name, value, problem } where `problem` is the
// message to show ("" when the row is a valid header). Only the text BEFORE the first ":" is the name, so
// a value with colons ("Bearer abc:def") stays whole.
function parseHeaderText(raw) {
    const text = raw.replace(/\s+$/, "");
    const hasControl = [...text].some((ch) => {
        const code = ch.charCodeAt(0);
        return code < 9 || (code > 9 && code < 32) || code === 127;
    });
    if (!text.trim()) return { empty: true };
    if (hasControl) {
        return { name: "", value: "", problem: "This header has line breaks or control characters. A header must be a single "
            + "line: remove the line breaks." };
    }
    const trimmed = text.trim();
    const colonIndex = trimmed.indexOf(":");
    const name = colonIndex === -1 ? "" : trimmed.slice(0, colonIndex).trim();
    const value = colonIndex === -1 ? "" : trimmed.slice(colonIndex + 1).trim();
    let problem = "";
    if (colonIndex === -1) {
        problem = "This header has no \":\". Write it as Name: Value (e.g. Authorization: Bearer ...).";
    } else if (!name) {
        problem = "This header has no name before the \":\". Write it as Name: Value (e.g. Authorization: Bearer ...).";
    } else if (!HEADER_NAME_PATTERN.test(name)) {
        problem = `"${name}" is not a valid header name (no spaces or special characters). Write it as Name: Value.`;
    } else {
        // dirsearch cannot send a header value outside plain ASCII: every request fails and the job stops at 0 %
        // (real, reported bug, 2026-12-11, e.g. "café" or a pasted "…").
        const foreign = [...value].find((ch) => ch.charCodeAt(0) > 126);
        if (foreign) {
            problem = `This header has "${foreign}", which is not a plain ASCII character, and dirsearch cannot send it. `
                + "Replace it (e.g. \"…\" with \"...\").";
        }
    }
    return { name, value, problem };
}
const MAX_THREADS = 500;  // per job; each thread costs memory (the server refuses more)
const MAX_CONCURRENT_JOBS = 10;  // jobs running at once per target
const MAX_NAME_LENGTH = 80;  // project and target names (the server refuses longer ones)

// The text of an API error. FastAPI answers a rejected value (422) with a LIST of {loc, msg}; turning that
// list into text gave "[object Object]" on screen, so each entry becomes "field: reason".
function describeApiError(body, fallback) {
    const detail = body && body.detail;
    if (Array.isArray(detail)) {
        const parts = detail.map((entry) => {
            const field = Array.isArray(entry.loc) ? entry.loc.filter((x) => x !== "body").join(" ") : "";
            const reason = String(entry.msg || "Invalid value").replace(/^Value error, /, "");
            return field ? `${field}: ${reason}` : reason;
        });
        return parts.join("; ") || fallback;
    }
    if (typeof detail === "string" && detail) return detail;
    return body && Object.keys(body).length ? JSON.stringify(body) : fallback;
}

async function api(path, opts) {
    const res = await fetch(path, {
        headers: { "Content-Type": "application/json" },
        ...opts,
    });
    if (!res.ok) {
        let message = res.statusText;
        let body = null;
        try {
            body = await res.json();
            message = describeApiError(body, res.statusText);
        } catch (e) { /* body wasn't JSON */ }
        const error = new Error(message);
        error.status = res.status;
        error.damaged = body && body.damaged ? body.damaged : null;  // set when a data file could not be read
        throw error;
    }
    if (res.status === 204) return null;
    return res.json();
}

function h(tag, attrs, children) {
    const el = document.createElement(tag);
    // Default every input/textarea to no spellcheck (no red squiggly
    // underlines) -- set before the loop below so an explicit `spellcheck`
    // in attrs (none currently pass one) would still win.
    if (tag === "input" || tag === "textarea") el.setAttribute("spellcheck", "false");
    for (const [k, v] of Object.entries(attrs || {})) {
        if (k === "text") el.textContent = v;
        else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
        else el.setAttribute(k, v);
    }
    for (const child of children || []) {
        if (child) el.appendChild(child);
    }
    return el;
}

function statusClass(status) {
    if (status === 401 || status === 403 || status === 429) return `status status-${status}`;
    const family = Math.floor(status / 100);
    return family >= 1 && family <= 5 ? `status status-${family}` : "status status-other";
}

// ---- In-app modal (replaces native alert() for content that needs real
// styling/scrolling -- e.g. a FAILED job's full error text) --------------
function showModal(title, bodyText) {
    const overlay = h("div", { class: "modal-overlay" });
    function close() { overlay.remove(); document.removeEventListener("keydown", onKeydown); }
    function onKeydown(e) { if (e.key === "Escape") close(); }
    overlay.addEventListener("click", (e) => { if (e.target === overlay) close(); });
    document.addEventListener("keydown", onKeydown);
    overlay.appendChild(h("div", { class: "modal-box" }, [
        h("div", { class: "modal-header" }, [
            h("h3", { text: title }),
            h("button", { type: "button", class: "modal-close-btn", text: "✕", onclick: close }),
        ]),
        h("div", { class: "modal-body", text: bodyText }),
    ]));
    document.body.appendChild(overlay);
}

// New Fuzz -> Custom options -> "View options": every option of the dirsearch the app runs, as its own
// --help-all prints them (asked from the backend each time, so it always matches the version in use), with a
// filter box on top. Read only.
let dirsearchHelpCache = null;
async function showDirsearchOptions() {
    const overlay = h("div", { class: "modal-overlay" });
    function close() { overlay.remove(); document.removeEventListener("keydown", onKeydown); }
    function onKeydown(e) { if (e.key === "Escape") close(); }
    overlay.addEventListener("click", (e) => { if (e.target === overlay) close(); });
    document.addEventListener("keydown", onKeydown);
    const title = h("h3", { text: "dirsearch options" });
    const pre = h("pre", { class: "dirsearch-options-text", text: "Loading…" });
    const { element: searchEl, input: search } = buildSearchInput({ placeholder: "Filter options…" });
    let fullText = "";
    // Keeps whole options: an option line plus the indented description lines under it.
    function applyFilter() {
        const query = search.value.trim().toLowerCase();
        if (!query) { pre.textContent = fullText; return; }
        // A block starts at every line that is not a description continuation (those are indented deeper).
        const isOption = (line) => /^\s{2,6}-/.test(line);
        const blocks = [];
        for (const line of fullText.split("\n")) {
            const continuation = /^\s{7,}\S/.test(line) && blocks.length;
            if (continuation) blocks[blocks.length - 1].push(line);
            else blocks.push([line]);
        }
        const shown = blocks.filter((b) => isOption(b[0]) && b.join("\n").toLowerCase().includes(query));
        pre.textContent = shown.length ? shown.map((b) => b.join("\n")).join("\n") : "No option matches.";
    }
    search.addEventListener("input", applyFilter);
    overlay.appendChild(h("div", { class: "modal-box dirsearch-options-box" }, [
        h("div", { class: "modal-header" }, [
            title,
            h("button", { type: "button", class: "modal-close-btn", text: "✕", onclick: close }),
        ]),
        h("div", { class: "dirsearch-options-search" }, [searchEl]),
        h("div", { class: "modal-body dirsearch-options-body" }, [pre]),
    ]));
    document.body.appendChild(overlay);
    search.focus();
    try {
        if (!dirsearchHelpCache) dirsearchHelpCache = await api("/api/engine/help");
        if (!dirsearchHelpCache.help) throw new Error("dirsearch did not print its options");
        fullText = dirsearchHelpCache.help;
        if (dirsearchHelpCache.version) title.textContent = `dirsearch options (${dirsearchHelpCache.version})`;
        applyFilter();
    } catch (err) {
        dirsearchHelpCache = null;
        pre.textContent = `Could not load the options: ${err.message}`;
    }
}

// ---- Damaged data files ---------------------------------------------------
// A project, target, tree or job whose file on disk cannot be read is listed in red instead of breaking the
// app. Clicking it explains what is wrong and offers the ways to put it right; the results and outputs
// stored on disk are never touched by a repair.
const DAMAGED_KIND_LABEL = { project: "Project", target: "Target", tree: "Tree", job: "Job" };

async function fetchDamaged(projectId, targetId) {
    const query = new URLSearchParams();
    if (projectId) query.set("project_id", projectId);
    if (targetId) query.set("target_id", targetId);
    try { return await api(`/api/damaged?${query}`); } catch (e) { return []; }
}

function showDamagedDialog(item, onChanged) {
    const overlay = h("div", { class: "modal-overlay" });
    function close() { overlay.remove(); document.removeEventListener("keydown", onKeydown); }
    function onKeydown(e) { if (e.key === "Escape") close(); }
    overlay.addEventListener("click", (e) => { if (e.target === overlay) close(); });
    document.addEventListener("keydown", onKeydown);

    const label = DAMAGED_KIND_LABEL[item.kind] || "Item";
    const result = h("div", { class: "damaged-result" });
    const buttons = h("div", { class: "damaged-actions" });
    const urlInput = h("input", { class: "damaged-url-input", placeholder: "Target base URL (e.g. https://api.example.com/)" });
    urlInput.hidden = true;  // only a target rebuild asks for the URL, and only after "Rebuild it" is pressed

    async function run(action, button) {
        buttons.querySelectorAll("button").forEach((b) => { b.disabled = true; });
        result.textContent = "";
        result.classList.remove("error");
        try {
            const answer = await api("/api/damaged/repair", {
                method: "POST",
                body: JSON.stringify({
                    kind: item.kind, project_id: item.project_id, target_id: item.target_id, job_id: item.job_id,
                    action, base_url: urlInput.value.trim() || null,
                }),
            });
            result.textContent = answer.message;
            if (onChanged) await onChanged();
            buttons.replaceChildren(h("button", { type: "button", class: "primary", text: "Close", onclick: close }));
        } catch (err) {
            result.textContent = err.message;
            result.classList.add("error");
            buttons.querySelectorAll("button").forEach((b) => { b.disabled = false; });
            if (button) button.focus();
        }
    }

    if (item.can_restore) {
        buttons.appendChild(h("button", {
            type: "button", class: "primary", text: "Restore the backup",
            title: "Put back the copy OptiFuzz made the last time this file was saved correctly.",
            onclick: (e) => run("restore", e.currentTarget),
        }));
    }
    if (item.can_rebuild) {
        const rebuildBtn = h("button", { type: "button", text: item.kind === "tree" ? "Start an empty tree" : "Rebuild it" });
        rebuildBtn.addEventListener("click", () => {
            if (item.needs_base_url && urlInput.hidden) {
                urlInput.hidden = false;
                urlInput.focus();
                result.textContent = "Type the target's base URL again, then press Rebuild it once more.";
                return;
            }
            run("rebuild", rebuildBtn);
        });
        buttons.appendChild(rebuildBtn);
    }
    if (item.can_remove) {
        buttons.appendChild(h("button", {
            type: "button", text: item.kind === "tree" ? "Set the file aside" : "Remove it from the list",
            title: "The damaged file is renamed (never deleted). Raw results on disk are not touched.",
            onclick: (e) => run("remove", e.currentTarget),
        }));
    }
    buttons.appendChild(h("button", { type: "button", text: "Close", onclick: close }));

    const how = {
        project: "Restoring the backup gets the project back as it was at its last good save. Without a backup, "
            + "Rebuild creates a new project file from the project's folder: its targets, jobs and results are "
            + "kept, but its notes and outputs-mirror folder must be set again.",
        target: "Restoring the backup gets the target back as it was at its last good save. Without a backup, "
            + "Rebuild asks for the base URL again; its jobs, results and tree are kept.",
        tree: "Restoring the backup gets the tree back as it was at its last good save. Otherwise you can start "
            + "an empty tree (the damaged file is kept aside, not deleted).",
        job: "Restoring the backup gets the job back as it was at its last good save. A job file cannot be "
            + "rebuilt, so otherwise it can only be taken off the list; the raw output files stay on disk.",
    }[item.kind] || "";
    overlay.appendChild(h("div", { class: "modal-box damaged-box" }, [
        h("div", { class: "modal-header" }, [
            h("h3", { text: item.kind === "tree" ? "The tree of this target is damaged" : `${label} "${item.name}" is damaged` }),
            h("button", { type: "button", class: "modal-close-btn", text: "✕", onclick: close }),
        ]),
        h("div", { class: "damaged-body" }, [
            h("p", {}, [h("strong", { text: "File: " }), document.createTextNode(item.path || item.file)]),
            h("p", {}, [h("strong", { text: "What is wrong: " }), document.createTextNode(item.reason)]),
            h("p", { text: how }),
            item.can_restore ? null : h("p", { class: "muted", text: "There is no backup copy of this file." }),
            h("p", { class: "muted", text: "Your results and outputs on disk are not touched by any of these options." }),
            urlInput,
            result,
            buttons,
        ]),
    ]));
    document.body.appendChild(overlay);
}

// A red card for a damaged project / target, shown among the normal ones.
function buildDamagedCard(item, onChanged) {
    const card = h("div", { class: "card damaged", title: "This item is damaged. Click to see why and how to fix it." }, [
        h("h3", {}, [h("span", { class: "damaged-badge", text: "Damaged" }), document.createTextNode(item.name)]),
        h("p", { text: item.reason }),
    ]);
    card.addEventListener("click", () => showDamagedDialog(item, onChanged));
    return card;
}

// A red banner for the damaged jobs / tree of the target being shown.
function buildDamagedBanner(items, onChanged) {
    if (!items.length) return null;
    const banner = h("div", { class: "damaged-banner", role: "alert" });
    banner.innerHTML = WARNING_ICON_SVG;
    banner.appendChild(h("span", {
        text: items.length === 1
            ? "1 file of this target is damaged and is not shown."
            : `${items.length} files of this target are damaged and are not shown.`,
    }));
    for (const item of items) {
        banner.appendChild(h("button", {
            type: "button", class: "damaged-banner-btn",
            text: `${DAMAGED_KIND_LABEL[item.kind]} ${item.kind === "tree" ? "" : item.name}`.trim() + " — see why",
            onclick: () => showDamagedDialog(item, onChanged),
        }));
    }
    return banner;
}

// ---- "Already fuzzed" history panel (shared by Results and TREE) --------
function wordlistBaseName(path) {
    if (!path) return "?";
    const parts = String(path).split(/[\\/]/);
    return parts[parts.length - 1] || path;
}

// Wordlist name only (never the full path, even nested in folders) +
// extensions used, taken from the most recent fuzz of this exact path.
function formatFuzzedTag(history) {
    if (!history || !history.length) return null;
    // Every distinct wordlist(+extensions) combo this path was ever fuzzed
    // with, newest first, not just the latest -- explicit request: two
    // fuzzes with different wordlists each need their own extensions shown,
    // not just whichever ran last.
    const seen = new Set();
    const parts = [];
    for (const entry of history) {
        const wordlists = (entry.wordlist_sources || []).map(wordlistBaseName).join(", ") || "?";
        const exts = (entry.extensions || []).join(",");
        const part = exts ? `${wordlists} (${exts})` : wordlists;
        if (!seen.has(part)) {
            seen.add(part);
            parts.push(part);
        }
    }
    return parts.join(", ");
}

// Positions a fixed-position floating box against an anchor element so it
// always stays fully on screen -- flips to whichever side (right-edge
// anchored instead of left-edge, above instead of below) actually has room,
// and caps its height to whatever room that side has (it scrolls
// internally past that, never past the viewport edge). Used for anything
// that needs to "float free" of a small/scrolling ancestor container
// instead of being clipped to it.
function positionFloatingBox(anchor, box, maxWidth) {
    const margin = 8;
    const rect = anchor.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    const boxMaxWidth = Math.min(maxWidth, vw - margin * 2);
    box.style.maxWidth = `${boxMaxWidth}px`;

    let left = rect.left;
    if (left + boxMaxWidth > vw - margin) {
        left = Math.max(margin, vw - margin - boxMaxWidth);
    }

    const spaceBelow = vh - rect.bottom - margin;
    const spaceAbove = rect.top - margin;
    let top;
    let maxHeight;
    if (spaceBelow >= 80 || spaceBelow >= spaceAbove) {
        top = rect.bottom + 4;
        maxHeight = Math.max(60, spaceBelow - 4);
    } else {
        maxHeight = Math.max(60, spaceAbove - 4);
        // Sits right above the anchor at the box's REAL height (not the whole free space).
        top = Math.max(margin, rect.top - 4 - Math.min(box.offsetHeight, maxHeight));
    }

    box.style.left = `${left}px`;
    box.style.top = `${top}px`;
    box.style.maxHeight = `${maxHeight}px`;
}

// ---- Right-click "Copy full path" on any clickable path link -----------
// Explicit request: every path link (Results/JOBS/TREE) needs this, and a
// nested row often only DISPLAYS its own last segment (the rest implied by
// indentation) -- the menu always copies the real, full path, never the
// shortened display text.
let openPathContextMenu = null;
function closePathContextMenu() {
    if (openPathContextMenu) {
        openPathContextMenu.remove();
        openPathContextMenu = null;
    }
}
document.addEventListener("click", closePathContextMenu);
document.addEventListener("scroll", closePathContextMenu, true);

// `getFullPath` may return a promise. Nothing is copied when it gives an empty value.
function attachCopyPathContextMenu(element, getFullPath, label = "Copy full path") {
    element.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        e.stopPropagation();
        closePathContextMenu();
        if (element._hideTooltip) element._hideTooltip();
        const item = h("button", { type: "button", class: "path-context-menu-item", text: label });
        item.addEventListener("click", async (ev) => {
            ev.stopPropagation();
            try {
                const value = await getFullPath();
                if (value) await navigator.clipboard.writeText(value);
            } catch (err) { /* clipboard permission denied or unavailable -- fail silently */ }
            closePathContextMenu();
        });
        const menu = h("div", { class: "path-context-menu" }, [item]);
        menu.style.left = `${e.clientX}px`;
        menu.style.top = `${e.clientY}px`;
        document.body.appendChild(menu);
        openPathContextMenu = menu;
        // Keep it fully on-screen regardless of where the click landed.
        const rect = menu.getBoundingClientRect();
        if (rect.right > window.innerWidth) menu.style.left = `${Math.max(8, window.innerWidth - rect.width - 8)}px`;
        if (rect.bottom > window.innerHeight) menu.style.top = `${Math.max(8, window.innerHeight - rect.height - 8)}px`;
    });
}

// Currently-visible attachTooltip() boxes, keyed by their anchor element --
// swept by the single MutationObserver below instead of relying on
// mouseleave alone. Real bug: the wordlist star's tooltip (attached to a
// button that toggles its OWN "default" state on click, then triggers a
// full re-render replacing that exact button) could get shown on hover,
// then have its anchor element removed by the click's rebuild before the
// mouse ever actually left it -- no mouseleave to hide it, so the box just
// stayed on screen permanently, orphaned. The observer below notices the
// anchor is gone and hides its box, regardless of which call site caused
// the removal or why.
const _visibleTooltipBoxes = new Map(); // element -> box
new MutationObserver(() => {
    if (!_visibleTooltipBoxes.size) return;
    for (const [el, box] of _visibleTooltipBoxes) {
        if (!document.body.contains(el)) {
            box.style.display = "none";
            _visibleTooltipBoxes.delete(el);
        }
    }
}).observe(document.body, { childList: true, subtree: true });

// A custom-styled hover tooltip (dark, matching the app) instead of the
// browser's own native `title=` (rendered by the OS/WebView2 with a plain
// white background that can't be themed). Safe to attach even to an
// element that gets rebuilt/replaced later (e.g. by a click handler on
// that same element) -- see the orphan-cleanup observer above.
// `text` may also be a function returning (a promise of) the text -- or of { heading, body }, shown as a bold
// line followed by the explanation -- looked up each time the tooltip opens.
function attachTooltip(el, text, maxWidth, alsoOnFocus = false) {
    const dynamic = typeof text === "function";
    const box = h("div", { class: "app-tooltip", text: dynamic ? "…" : text });
    document.body.appendChild(box);
    let openToken = 0; // a lookup that finishes after the pointer left (or after a right-click) must not show the box
    const show = async () => {
        if (!document.body.contains(el)) { box.remove(); return; }
        const token = ++openToken;
        if (dynamic) {
            const content = await text();
            if (token !== openToken || !content) return;
            if (typeof content === "string") {
                box.textContent = content;
            } else {
                // { heading, body }: a bold first line, then the explanation on its own line
                box.textContent = "";
                box.append(h("strong", { class: "app-tooltip-heading", text: content.heading }), h("div", { text: content.body }));
            }
        }
        box.style.display = "block";
        positionFloatingBox(el, box, maxWidth || 320);
        _visibleTooltipBoxes.set(el, box);
    };
    const hide = () => {
        openToken++;
        box.style.display = "none";
        _visibleTooltipBoxes.delete(el);
    };
    el._hideTooltip = hide;
    el.addEventListener("mouseenter", show);
    el.addEventListener("mouseleave", hide);
    if (alsoOnFocus) {
        el.addEventListener("focus", show);
        el.addEventListener("blur", hide);
    }
    return el;
}

// Hovering a target card's "currently fuzzing" dot: a vertical list of
// every running job's path + progress, path muted, percent in orange --
// structured content attachTooltip's plain-text version can't do, so this
// builds its own box the same way (same .app-tooltip base + positioning).
function attachRunningJobsTooltip(el, runningJobs) {
    const box = h("div", { class: "app-tooltip running-jobs-tooltip" }, runningJobs.map((j) =>
        h("div", { class: "running-jobs-tooltip-row" }, [
            h("span", { class: "running-jobs-tooltip-path", text: (j.target ? `${j.target} ` : "") + (j.fuzz_keyword ? fuzzShownPath(j.path, j.fuzz_keyword) : pathWithoutQuery(j.path)) }),
            h("span", { class: "running-jobs-tooltip-percent", text: `${j.percent}%` }),
        ])
    ));
    document.body.appendChild(box);
    el.addEventListener("mouseenter", () => {
        if (!document.body.contains(el)) { box.remove(); return; }
        box.style.display = "block";
        positionFloatingBox(el, box, 320);
    });
    el.addEventListener("mouseleave", () => { box.style.display = "none"; });
    return el;
}

// One header NAME chip -- hovering it grows a small box with the full
// "Name: value", positioned against the *viewport* (not this table's own,
// possibly small, container) so it can use whatever screen space it needs
// and open toward whichever side/direction actually has room. Closes the
// instant the mouse leaves this specific chip. Clicking it copies the same
// "Name: value" text to the clipboard, with a brief "Copied!" swap on the
// chip's own label as the only feedback (this app has no toast/snackbar
// system to reuse).
// `fullText` overrides what hover shows and click copies (default "Name: value");
// the job's query string chip passes the bare "?a=a" so it never reads like a header.
function buildHeaderNameChip(name, value, fullText = `${name}: ${value}`) {
    const chip = h("span", { class: "fuzz-history-header-chip", text: name });
    const hoverBox = h("div", { class: "fuzz-history-header-hover", text: fullText });
    chip.appendChild(hoverBox);
    chip.addEventListener("mouseenter", () => {
        hoverBox.style.display = "block";
        positionFloatingBox(chip, hoverBox, 420);
    });
    chip.addEventListener("mouseleave", () => { hoverBox.style.display = "none"; });
    let copyResetTimer = null;
    chip.addEventListener("click", async () => {
        try {
            await navigator.clipboard.writeText(fullText);
        } catch (e) {
            return; // clipboard permission denied or unavailable -- fail silently, no feedback to show
        }
        const label = chip.firstChild; // the text node set by h()'s `text:` option, before hoverBox got appended
        // Real, reported bug: reading label.textContent as "the original" broke
        // on a second click while "Copied!" was still showing -- it captured
        // "Copied!" itself as the value to restore to, and the earlier timeout
        // (still pending) later overwrote the correct restore with that wrong
        // one, leaving the label stuck on "Copied!" forever. `name` (the
        // chip's own closure variable, never mutated) is always the real
        // value to restore to; clearing any still-pending timer before
        // scheduling a new one is what stops the two from racing.
        if (copyResetTimer !== null) clearTimeout(copyResetTimer);
        label.textContent = "Copied!";
        copyResetTimer = setTimeout(() => { label.textContent = name; copyResetTimer = null; }, 1000);
    });
    return chip;
}

// Compact horizontal table: one row per fuzz job against this exact path.
// `hideStatus`: the JOBS "i" info button's own single-job case passes
// true -- explicit request: Status there is redundant (the row right
// above this exact panel already shows this exact job's own status pill),
// unlike TREE/Results' own multi-row history (a path fuzzed several times
// can genuinely have a different status each time, so Status stays there).
// The "Raw" cell of a job's details: an arrow that opens the job's raw .txt, as copied into the project's
// outputs mirror. The original raw files stay untouched because they feed the app. Hover shows where the
// copy is (or that a mirror must be set), right-click offers "Copy path".
function buildRawCell(entry) {
    const jobId = entry.job_id || entry.id;
    const button = h("button", { type: "button", class: "icon-btn raw-link-btn" });
    button.innerHTML = ARROW_UP_RIGHT_ICON_SVG;
    const cell = h("td", { class: "jobs-col-center" }, [button]);
    if (!jobId) return cell;
    const lookUp = () => api(`/api/jobs/${jobId}/raw-mirror`);
    attachTooltip(button, async () => {
        try {
            const info = await lookUp();
            if (!info.configured) {
                return "Set an Outputs mirror folder (on the project's targets page) to open this job's raw file from here.";
            }
            return info.exists ? info.path : `${info.path} (not copied yet: the job has not finished)`;
        } catch (err) {
            return "Could not look up the raw file.";
        }
    }, 520);
    button.addEventListener("click", async (e) => {
        e.stopPropagation();
        try {
            await api(`/api/jobs/${jobId}/raw-mirror/open`, { method: "POST" });
        } catch (err) {
            alert(`Could not open the raw file: ${err.message}`);
        }
    });
    attachCopyPathContextMenu(button, async () => (await lookUp()).path || "", "Copy path");
    return cell;
}

// A file name that may wrap: line breaks are offered right after "_", "-" and "." (so it splits between its
// words, "a_really_long_" / "list.txt"), and the cell's overflow-wrap still breaks a piece too long for one line.
function breakableText(text) {
    const nodes = [];
    for (const part of String(text).split(/(?<=[_.\-])/)) {
        if (nodes.length) nodes.push(document.createElement("wbr"));
        nodes.push(document.createTextNode(part));
    }
    return nodes;
}

// The Extensions cell of a job's details: the ones typed, or -- when none were -- the default list
// dirsearch used instead (frozen on the job when it was created), marked "(default)".
function extensionsCellText(extensions, cfg) {
    if (extensions.length) return extensions.join(",");
    const defaults = (cfg && cfg.default_extensions) || [];
    return defaults.length ? `${defaults.join(",")} (default)` : "—";
}

function buildFuzzHistoryPanel(history, hideStatus, onResultsClick) {
    if (!history || !history.length) {
        return h("div", { class: "hint", text: "Not fuzzed yet from this exact path." });
    }
    // Date now shows in every one of these panels (Results/TREE's own
    // multi-row history too, not just JOBS' single-job one, explicit
    // request 2026-09-24) -- entries reach this function in two different
    // shapes depending on caller: JOBS' own jobToHistoryEntry() flattens
    // `extensions`/`date` to the top level, but Results passes raw Job
    // objects straight through (fuzzHistoryForPath()), which only ever have
    // `config.extensions` and `started_at`/`created_at`, never a top-level
    // `extensions`/`date` at all -- reading straight from `entry.extensions`
    // silently showed "—" for every Results row's Extensions column before
    // this fix, unnoticed until Date needed the same raw-job fallback.
    const anyDate = history.some((entry) => entry.date || entry.started_at || entry.created_at);
    // Jobs made with the fuzz word fuzz a pattern, not one path: in a history of SEVERAL jobs (Results/Tree) their pattern
    // needs its own column to tell them apart. Never in JOBS' own details (hideStatus): the row above already shows
    // that job's path, so the column only repeated it (explicit request).
    const anyPattern = !hideStatus && history.some((entry) => entry.fuzz_keyword);
    let anyQuery = false;
    const rows = history.map((entry) => {
        const cfg = entry.config || {};
        const extensions = entry.extensions || cfg.extensions || [];

        const headersCell = h("td", {});
        const headerEntries = Object.entries(cfg.headers || {});
        // A query string in the job's URL ("?a=a") is not a header, but it is
        // a per-request addition just like one: shown first as "query*" (hover
        // = the full query), with the footnote under the table explaining it.
        // A query with the fuzz word in it is already shown whole in the Path column: the chip is for fixed queries.
        let query = queryOfUrl(entry.fuzz_keyword ? entry.path : (entry.path || cfg.url));
        if (entry.fuzz_keyword && query.includes(entry.fuzz_keyword)) query = "";
        if (query) {
            headersCell.appendChild(buildHeaderNameChip("query*", query, query));
            anyQuery = true;
        }
        headerEntries.forEach(([name, value], idx) => {
            if (idx > 0 || query) headersCell.appendChild(document.createTextNode(", "));
            headersCell.appendChild(buildHeaderNameChip(name, String(value)));
        });
        if (!headerEntries.length && !query) headersCell.appendChild(document.createTextNode("—"));

        // Explicit order (2026-10-10): threads, force-ext, AUTH, auto pause,
        // THEN whatever else was actually set -- not alphabetical/insertion
        // order, so the options a pentest cares about most read first.
        const other = [];
        if (cfg.threads) other.push(`threads ${cfg.threads}`);
        if (cfg.force_extensions) other.push("force-ext");
        // "AUTH" is never part of the dirsearch config itself (purely a
        // naming convention, see api/jobs.py's own comment) -- the only record of
        // it is the "__AUTH" suffix on the job's own output_stem.
        if (entry.output_stem && entry.output_stem.endsWith("__AUTH")) other.push("AUTH");
        if (entry.pause_on_status && entry.pause_on_status.length) other.push(`auto pause ${entry.pause_on_status.join(",")}`);
        if (cfg.http_method && cfg.http_method !== "GET") other.push(cfg.http_method);
        if (cfg.proxy) other.push(`proxy ${cfg.proxy}`);
        if (cfg.disabled_default_headers && cfg.disabled_default_headers.length) other.push(`no ${cfg.disabled_default_headers.join(", ")}`);
        if (cfg.extra_args && cfg.extra_args.length) other.push(cfg.extra_args.join(" "));

        const cells = [];
        if (!hideStatus) cells.push(h("td", {}, [h("span", { class: `job-status job-${entry.status}`, text: entry.status })]));
        if (anyPattern) {
            cells.push(h("td", {}, [entry.fuzz_keyword
                ? buildFuzzPathText(fuzzShownPath(entry.path, entry.fuzz_keyword), entry.fuzz_keyword)
                : h("span", { text: pathWithoutQuery(entry.path) || "—" })]));
        }
        // A long wordlist name wraps onto several lines inside its own column, never running over Extensions
        // (explicit request: wrapped, not cut with "…").
        const wordlistText = (entry.wordlist_sources || []).map(wordlistBaseName).join(", ") || "?";
        cells.push(
            h("td", { class: "fuzz-history-wordlist" }, breakableText(wordlistText)),
            h("td", { text: extensionsCellText(extensions, cfg) }),
            headersCell,
            h("td", { text: other.join(" · ") || "—" }),
        );
        // Results count -- between Other options and Date. NOT shown at all in
        // JOBS' own single-job panel (hideStatus) -- explicit request: that
        // panel is narrower and the extra column overflowed it; the already-
        // visible count in the main JOBS row is the clickable one there instead
        // (see the main table's own Results cell).
        if (!hideStatus) {
            const text = entry.result_count == null ? "—" : String(entry.result_count);
            const resultsCell = h("td", { class: "jobs-col-center" });
            if (onResultsClick && entry.result_count) {
                resultsCell.appendChild(h("button", {
                    type: "button", class: "results-count-link", text, title: "Go to Results",
                    onclick: (e) => { e.stopPropagation(); onResultsClick(); },
                }));
            } else {
                resultsCell.textContent = text;
            }
            cells.push(resultsCell);
        }
        if (anyDate) {
            const dateValue = entry.date || entry.started_at || entry.created_at;
            cells.push(h("td", { class: "jobs-date-cell", text: dateValue ? formatJobDate(dateValue) : "—" }));
        }
        cells.push(buildRawCell(entry));
        return h("tr", {}, cells);
    });
    const headCells = [];
    if (!hideStatus) headCells.push(h("th", { text: "Status" }));
    if (anyPattern) headCells.push(h("th", { text: "Path" }));
    headCells.push(
        h("th", { text: "Wordlist" }), h("th", { text: "Extensions" }),
        h("th", { text: "Headers" }), h("th", { text: "Options" }),
    );
    if (!hideStatus) headCells.push(h("th", { text: "Results", class: "jobs-col-center" }));
    if (anyDate) headCells.push(h("th", { text: "Date" }));
    headCells.push(h("th", { text: "Raw", class: "jobs-col-center" }));
    const sections = [h("thead", {}, [h("tr", {}, headCells)]), h("tbody", {}, rows)];
    if (anyQuery) {
        sections.push(h("tfoot", {}, [h("tr", {}, [
            h("td", { class: "fuzz-history-note", colspan: String(headCells.length), text: "* query = query string appended to every request (not a header)" }),
        ])]));
    }
    return h("table", { class: `fuzz-history-table${hideStatus ? " no-status" : ""}${anyDate ? " with-date" : ""}${anyPattern ? " with-path" : ""}` }, sections);
}

// Full-width row under the triggering row (same shape as the inline fuzz
// launcher row) -- brief, read-only, closes on any click outside it or its
// toggle "Fuzzed" tag (wired by each caller).
function buildFuzzHistoryRow(colCount, history, onResultsClick) {
    return h("tr", { class: "fuzz-history-row" }, [
        h("td", { colspan: String(colCount) }, [
            h("div", { class: "fuzz-history-panel" }, [buildFuzzHistoryPanel(history, undefined, onResultsClick)]),
        ]),
    ]);
}

// The "Fuzzed" tag itself IS the toggle for the history panel above --
// replaces the separate 🔍 icon this used to be paired with. `detail`
// (wordlist + extensions) is shown next to it in TREE, but left out in
// Results -- just the plain "Fuzzed" label there.
function buildFuzzedTagButton(detail, isOpen, onToggle) {
    return h("button", {
        type: "button",
        class: `fuzzed-tag fuzz-history-toggle${isOpen ? " active" : ""}`,
        title: "Already fuzzed — click for history",
        text: detail ? `Fuzzed: ${detail}` : "Fuzzed",
        onclick: (e) => { e.stopPropagation(); onToggle(); },
    });
}

// ---- Downloads (exports) -------------------------------------------------
// In the desktop app the file is saved through the app itself (a Save As dialog over this window) and a small
// notice appears at the top right INSIDE the window, instead of the web view's own download popup, which could
// open outside the window on another screen. A plain browser tab just downloads the URL.
let downloadNotice = null;

function closeDownloadNotice() {
    if (downloadNotice) {
        downloadNotice.remove();
        downloadNotice = null;
    }
}

function showDownloadNotice(saved) {
    closeDownloadNotice();
    const desktopApi = () => window.pywebview.api;
    const run = async (call) => {
        try { await call(); } catch (err) { alert(`Could not do that: ${err.message || err}`); }
        closeDownloadNotice();
    };
    const notice = h("div", { class: "download-notice", role: "status" }, [
        h("div", { class: "download-notice-title", text: "Download saved" }),
        h("div", { class: "download-notice-name", text: saved.name, title: saved.path }),
        h("div", { class: "download-notice-actions" }, [
            h("button", { type: "button", class: "primary", text: "Open file", onclick: () => run(() => desktopApi().open_download(saved.path)) }),
            h("button", { type: "button", text: "Show in folder", onclick: () => run(() => desktopApi().show_download(saved.path)) }),
        ]),
        h("button", { type: "button", class: "download-notice-close", title: "Close", text: "×", onclick: closeDownloadNotice }),
    ]);
    downloadNotice = notice;
    document.body.appendChild(notice);
    setTimeout(() => { if (downloadNotice === notice) closeDownloadNotice(); }, 20000);
}

async function downloadFromServer(path) {
    const desktopApi = window.pywebview && window.pywebview.api;
    if (!desktopApi || !desktopApi.save_download) {
        window.location.href = path;
        return;
    }
    try {
        const saved = await desktopApi.save_download(window.location.origin + path);
        if (saved && saved.error) alert(`Could not save the file: ${saved.error}`);
        else if (saved) showDownloadNotice(saved);
    } catch (err) {
        alert(`Could not save the file: ${err.message || err}`);
    }
}

async function openResultUrl(url) {
    try {
        await api("/api/open-url", { method: "POST", body: JSON.stringify({ url }) });
    } catch (err) {
        alert(`Could not open browser: ${err.message}`);
    }
}

// A clickable path for JOBS/TREE rows, which only ever have a relative
// `path` (unlike a Results row, which already carries dirsearch's own
// absolute `url`) -- resolves it against the target's base_url and opens it
// the same way Results does.
function buildClickablePath(path, baseUrl, displayText) {
    let absolute;
    try { absolute = new URL(path, baseUrl).href; } catch (err) { absolute = baseUrl; }
    const link = h("a", {
        class: "result-path-link", href: "#", text: displayText != null ? displayText : path, title: absolute,
    });
    link.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        openResultUrl(absolute);
    });
    attachCopyPathContextMenu(link, () => path);
    return link;
}

// The path of a job made with the fuzz word in it: not a link (it is a pattern, not a page), the word painted as a tag.
function buildFuzzJobPath(job) {
    const text = buildFuzzPathText(fuzzShownPath(job.path, job.fuzz_keyword), job.fuzz_keyword);
    text.title = `${job.fuzz_keyword} stands for each word of the wordlist`;
    attachCopyPathContextMenu(text, () => job.path);
    return text;
}

function formatProgress(job) {
    // Real, extension-aware request counts (job.total_wordlist_requests,
    // job.completed_requests -- backend/job_manager/wordlist_resolver.py),
    // not the raw wordlist line count -- this REST-fetched view is what
    // refreshJobs() rebuilds the row from on every job.queued/started/
    // completed/failed/stopped/paused SSE event (e.g. clicking Stop), so it
    // has to use the same units as the live job.progress SSE handler
    // (below) or it visibly "reverts" to a different, wrong number the
    // moment one of those events fires. Only moves at pause/resume
    // checkpoints here (no live within-run data in a plain REST fetch) --
    // matches the live handler's own between-events cadence.
    const total = job.total_wordlist_requests || job.total_wordlist_lines;
    if (!total) return { pct: "0%", detail: "" };
    const done = job.status === "COMPLETED" ? total : Math.min(job.completed_requests, total);
    const pct = Math.round((done / total) * 100);
    return { pct: `${pct}%`, detail: ` (${done}/${total})` };
}

// The "xx%" and the "(done/total)" detail have deliberately different
// weight -- explicit request: the percentage itself stays plain/white (the
// number that actually matters at a glance), only the "(done/total)" detail
// is muted.
function renderProgressCell(cell, progress) {
    cell.innerHTML = "";
    cell.appendChild(document.createTextNode(progress.pct));
    cell.appendChild(h("span", { class: "jobs-progress-detail", text: progress.detail }));
}

function formatJobDate(iso) {
    if (!iso) return "—";
    const d = new Date(iso);
    const pad = (n) => String(n).padStart(2, "0");
    return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()}, ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatElapsed(ms) {
    if (ms == null) return "—";
    const totalSeconds = Math.floor(ms / 1000);
    const pad = (n) => String(n).padStart(2, "0");
    return `${pad(Math.floor(totalSeconds / 3600))}:${pad(Math.floor((totalSeconds % 3600) / 60))}:${pad(totalSeconds % 60)}`;
}

// Only one card menu (Project/Target "⋮") open across the whole page at a
// time -- opening one closes whichever other one was already open.
let openCardMenu = null;

function buildCardMenu(onDelete, onRename, onMove, deleteConfirm) {
    function closeMenu() {
        menu.hidden = true;
        if (openCardMenu === menu) openCardMenu = null;
    }

    const menu = h("div", { class: "card-menu", hidden: "hidden" }, [
        onRename ? h("button", {
            type: "button",
            text: "Rename",
            onclick: async (e) => {
                e.stopPropagation();
                closeMenu();
                await onRename();
            },
        }) : null,
        onMove ? h("button", {
            type: "button",
            text: "Move",
            onclick: (e) => {
                e.stopPropagation();
                closeMenu();
                onMove();
            },
        }) : null,
        h("button", {
            class: "danger-item",
            type: "button",
            text: "Delete",
            onclick: async (e) => {
                e.stopPropagation();
                closeMenu();
                if (!confirm(deleteConfirm || "This action is not reversible and will delete all related files. Continue?")) return;
                await onDelete();
            },
        }),
    ]);
    const button = h("button", {
        class: "card-menu-btn",
        type: "button",
        title: "More options",
        text: "⋮",
        onclick: (e) => {
            e.stopPropagation();
            if (!menu.hidden) {
                closeMenu();
                return;
            }
            if (openCardMenu) openCardMenu.hidden = true;
            menu.hidden = false;
            openCardMenu = menu;
        },
    });

    function onDocumentClick(e) {
        if (!document.body.contains(button)) {
            document.removeEventListener("click", onDocumentClick);
            return;
        }
        if (e.target !== button && !menu.contains(e.target)) closeMenu();
    }
    document.addEventListener("click", onDocumentClick);

    return [button, menu];
}

// In-place rename, no browser prompt() dialog: `tag` builds the display
// element (e.g. "h3"); calling the returned startEdit() (from the card's
// "Rename" menu item) turns it into a text input pre-filled with the
// current name, Enter or clicking away saves (skipped if empty or
// unchanged), Escape cancels. `onSave` persists it (throwing surfaces as an
// inline alert and reverts the display).
function buildEditableName(tag, name, onSave) {
    const container = h(tag, {});

    // Display mode is plain text -- entering edit mode is triggered
    // externally (the card's "Rename" menu item calls the returned
    // startEdit()), not by clicking the name itself.
    function renderDisplay() {
        container.innerHTML = "";
        container.onclick = null;
        container.textContent = name;
    }

    function renderEdit() {
        container.innerHTML = "";
        container.onclick = (e) => e.stopPropagation();
        const input = h("input", { class: "inline-rename-input", value: name });
        container.appendChild(input);
        input.addEventListener("click", (e) => e.stopPropagation());
        input.focus();
        input.select();

        let settled = false;
        async function commit() {
            if (settled) return;
            settled = true;
            const newName = input.value.trim();
            if (!newName || newName === name) {
                renderDisplay();
                return;
            }
            try {
                await onSave(newName);
                name = newName;
            } catch (err) {
                alert(`Could not rename: ${err.message}`);
            }
            renderDisplay();
        }
        input.addEventListener("keydown", (e) => {
            if (e.key === "Enter") {
                e.preventDefault();
                commit();
            } else if (e.key === "Escape") {
                settled = true;
                renderDisplay();
            }
        });
        input.addEventListener("blur", commit);
    }

    renderDisplay();
    return { element: container, startEdit: renderEdit };
}

// Fire-and-forget: called from render() right as Results is left (see
// activeResultsView's own comment) -- never blocks the route switch on this
// round-trip, and a failure here just means NEW badges won't have advanced
// their watermark this one time (non-critical, self-corrects next visit).
async function markResultsSeenFor(projectId, targetId, keys) {
    if (!keys.length) return;
    try {
        await api(`/api/projects/${projectId}/targets/${targetId}/results/mark-seen`, {
            method: "POST", body: JSON.stringify({ keys }),
        });
    } catch (e) { /* non-critical */ }
}

function closeStream() {
    if (currentStream) {
        currentStream.close();
        currentStream = null;
    }
    if (currentResultsPoll) {
        clearInterval(currentResultsPoll);
        currentResultsPoll = null;
    }
    if (currentJobsTicker) {
        clearInterval(currentJobsTicker);
        currentJobsTicker = null;
    }
}

function parseRoute() {
    const parts = location.hash.replace(/^#\/?/, "").split("/").filter(Boolean);
    if (parts.length >= 2 && parts[0] === "folders") return { view: "projects", folderId: parts[1] };
    if (parts.length >= 4 && parts[0] === "projects" && parts[2] === "targets") {
        // "jobs" (New Fuzz + Running/Jobs) is the default landing tab --
        // no sub-route segment.
        let tab = "jobs";
        if (parts[4] === "results") tab = "results";
        else if (parts[4] === "tree") tab = "tree";
        return { view: "workspace", projectId: parts[1], targetId: parts[3], tab };
    }
    if (parts.length >= 2 && parts[0] === "projects") {
        return { view: "targets", projectId: parts[1] };
    }
    return { view: "projects" };
}

// Only one render builds at a time (they share `app`, `currentStream` and the
// timers). A navigation that arrives meanwhile (Back, a breadcrumb link) only
// marks the running render as stale: it finishes without painting, and the
// newest route is built right after -- never an old page swapped in over the
// one just asked for.
let renderRunning = false;
let renderStale = false;

async function render() {
    if (renderRunning) {
        renderStale = true;
        return;
    }
    renderRunning = true;
    try {
        do {
            renderStale = false;
            await renderOnce();
        } while (renderStale);
    } finally {
        renderRunning = false;
    }
}

async function renderOnce() {
    // Explicitly save the OUTGOING route's scroll position before touching
    // the DOM at all, then switch tracking to the new route immediately --
    // swapping #app's children further below can itself fire a scroll
    // event on #scroll-area (the browser clamps scrollTop once the content
    // is suddenly much shorter than before), and if `currentRouteKey` still
    // pointed at the old route when that fired, it would silently
    // overwrite the correct position just saved here with that clamped
    // (near-zero) one. Switching the key first means any such spurious
    // event lands on the new route instead, which gets its real position
    // restored below anyway.
    if (currentRouteKey) scrollPositions.set(currentRouteKey, scrollArea.scrollTop);

    // Leaving Results (any navigation away from it, including to a
    // different target/project) updates the seen-watermark for what was
    // just shown -- see activeResultsView's own comment above. Fire-and-
    // forget: never blocks the route switch on a network round-trip.
    if (activeResultsView) {
        markResultsSeenFor(activeResultsView.projectId, activeResultsView.targetId, activeResultsView.getKeys());
        activeResultsView = null;
    }

    closeStream();
    resultsRepaint = null;
    resultsReveal = null;
    // Real, reported bug this fixes ("tabs keep flickering" switching
    // JOBS/RESULTS/TREE): the previous approach built the new page directly
    // into the LIVE #app (hidden via visibility, then innerHTML cleared,
    // then rebuilt, then revealed) -- every await along the way (fetching
    // jobs/results/tree data) was a point where the browser could paint a
    // frame, and while #app was hidden that frame showed nothing at all:
    // a real, visible blank flash between the old tab's content
    // disappearing and the new tab's popping in, confirmed directly via a
    // MutationObserver timing capture (~50ms hidden gap; short, but well
    // above a single frame, and long enough to read as a flicker).
    //
    // Fixed by building into a detached scratch <main> instead -- a REAL
    // <main> tag (not a plain <div>) so it picks up the tag-selector
    // styles.css rule (`main { padding/max-width/margin }`) automatically,
    // giving it accurate layout for any measurement code run during
    // construction (e.g. buildNewFuzzForm-adjacent code reading
    // `tabs.offsetHeight`) -- `position: fixed` + `visibility: hidden`
    // keeps it attached to the document (so layout/offsetHeight work at
    // all, unlike a truly detached node) while contributing nothing to any
    // paint or to #scroll-area's own layout. The REAL #app's old content
    // stays fully visible and untouched on screen for the page's whole
    // build time; only the final swap (moving the finished scratch
    // content into #app, one synchronous DOM call) ever changes what's on
    // screen -- old and new content, never a blank state between them.
    const scratch = document.createElement("main");
    scratch.style.position = "fixed";
    scratch.style.top = "0";
    scratch.style.left = "0";
    scratch.style.right = "0";
    scratch.style.visibility = "hidden";
    scratch.style.pointerEvents = "none";
    document.body.appendChild(scratch);
    const liveApp = app;
    app = scratch;

    const route = parseRoute();
    const routeKey = routeKeyFor(route);
    pendingBreadcrumb = null;
    try {
        if (route.view === "projects") await renderProjects(route.folderId || "");
        else if (route.view === "targets") await renderTargets(route.projectId);
        else await renderWorkspace(route.projectId, route.targetId, route.tab);
    } catch (err) {
        app.appendChild(h("div", { class: "error-banner", text: err.message }));
    }
    if (renderStale) {
        // Another navigation came in while this page was loading: drop it.
        scratch.remove();
        app = liveApp;
        closeStream();
        return;
    }
    // currentRouteKey switches to the new route BEFORE the swap below, for
    // the same "a spurious clamp-scroll event must land on the new route,
    // not overwrite the old one's saved position" reason explained above.
    currentRouteKey = routeKey;
    if (pendingBreadcrumb) paintBreadcrumb(pendingBreadcrumb);
    pendingBreadcrumb = null;
    liveApp.replaceChildren(...scratch.childNodes);
    scratch.remove();
    app = liveApp;
    // Restore this route's own remembered scroll position (0 the first
    // time it's ever visited) now that the swap above is done.
    // A pending "jump to this path" request (goToResultsAndReveal) for this
    // exact project+target's Results tab takes over the normal scroll
    // restore entirely -- it sets its own scroll position.
    let revealed = false;
    if (pendingResultsReveal && route.view === "workspace" && route.tab === "results"
        && pendingResultsReveal.projectId === route.projectId && pendingResultsReveal.targetId === route.targetId) {
        const path = pendingResultsReveal.path;
        if (resultsReveal) { resultsReveal(path); revealed = true; }
    }
    pendingResultsReveal = null; // one-shot, whether or not it could be honored
    if (!revealed) {
        scrollArea.scrollTop = scrollPositions.get(routeKey) || 0;
        if (resultsRepaint) resultsRepaint();
    }
}

// A result/tree path's grouping key: "/admin" and "/admin/" are the same
// place. dirsearch reports a redirecting directory as the bare path (e.g.
// "/api" with redirect "/api/", not "/api/" itself -- verified against a
// real run), so grouping/matching always goes through this, never raw
// string comparison.
function normalizeKey(path) {
    if (path === "/" || path === "") return "/";
    return path.endsWith("/") ? path.slice(0, -1) : path;
}

// Which of the rows sharing one place ("/x" and "/x/" are two separate rows, each with
// its own answer) is THE one that carries the Fuzzed tag and the children. The rule
// looks at the answers, never assumes which spelling is the real one -- servers differ
// ("/x" -> 301 -> "/x/" on one, "/x/" -> 308 -> "/x" on another): a row that is not a
// redirect first, then the one with the slash (what dirsearch requests as the
// directory), then the first. Mirrors tree_service.primary_paths.
function itemIsRedirect(item) {
    if (item.redirect) return true;
    const status = item.status && typeof item.status === "object" ? item.status.status : item.status;
    return [301, 302, 303, 307, 308].includes(status);
}
function pickPrimaryItem(items) {
    const real = items.filter((it) => !itemIsRedirect(it));
    const pool = real.length ? real : items;
    return pool.find((it) => it.path === "/" || it.path.endsWith("/")) || pool[0];
}

// ---- Sorting by Status / Size (Results and TREE) -----------------------------------------------
// Sorting is tree-aware: it only reorders SIBLINGS. The parents are sorted among themselves and, inside
// each parent, its children are sorted among themselves, so a child never leaves its parent.
// Clicking a header cycles: descending (grey ▼) -> ascending (grey ▲) -> original order (no arrow).
function sizeToBytes(text) {
    const match = /^\s*([\d.]+)\s*([KMGT]?)B?\s*$/i.exec(String(text || ""));
    if (!match) return null;
    const unit = match[2].toUpperCase();
    return parseFloat(match[1]) * 1024 ** (unit ? "KMGT".indexOf(unit) + 1 : 0);
}
// `item` is a Results row (status: number, size: text) or a TREE node (status: { status, size }).
function itemSortValue(item, column) {
    const st = item.status && typeof item.status === "object" ? item.status : null;
    if (column === "status") {
        const value = st ? st.status : item.status;
        return typeof value === "number" ? value : null;
    }
    return sizeToBytes(st ? st.size : item.size);
}
function nextSort(sort, column) {
    if (!sort || sort.column !== column) return { column, dir: -1 };
    return sort.dir === -1 ? { column, dir: 1 } : null;
}
// A <th> that cycles `getSort()` through nextSort() when clicked and shows the grey arrow.
function buildSortHeader(label, column, getSort, setSort) {
    const arrow = h("span", { class: "sort-arrow" });
    const th = h("th", { class: "sortable", title: `Sort by ${label.toLowerCase()}` }, [document.createTextNode(label), arrow]);
    const paint = () => {
        const sort = getSort();
        arrow.textContent = sort && sort.column === column ? (sort.dir === -1 ? "▼" : "▲") : "";
    };
    th.addEventListener("click", () => { setSort(nextSort(getSort(), column)); });
    paint();
    th.repaintSort = paint;
    return th;
}

// A job's path may carry a query string ("/gs/htc/?a=a": dirsearch appends it
// to every word). The query is part of what gets requested, but the place
// being fuzzed -- what TREE, Results grouping and the "Fuzzed" tags match on --
// is only the path before it.
function pathWithoutQuery(path) {
    return String(path || "").split(/[?#]/)[0];
}

// The place a job fuzzes (the one that carries its "Fuzzed" tag): its path without the query, or -- for a job made
// with the fuzz word -- the directory the word sits in ("/api/" for "/api/FUZZ/crash", "/search/" for "/search/?q=FUZZ").
// A pattern as shown in the Path of a job or of its history: a fixed query ("?mode=raw") lives in the Headers
// chip like it does for any job, so it is left out here; a query that holds the fuzz word is part of the pattern.
function fuzzShownPath(path, keyword) {
    const text = String(path || "");
    const at = text.indexOf("?");
    return at !== -1 && !text.slice(at).includes(keyword) ? text.slice(0, at) : text;
}

function jobFuzzedPath(job) {
    const path = String(job.path || "");
    if (job.fuzz_keyword && path.includes(job.fuzz_keyword)) {
        const before = path.slice(0, path.indexOf(job.fuzz_keyword)).split("?")[0];
        return before.slice(0, before.lastIndexOf("/") + 1) || "/";
    }
    return pathWithoutQuery(path);
}

// The "?a=a" part of a path or URL ("" when there is none).
function queryOfUrl(value) {
    const text = String(value || "").split("#")[0];
    const at = text.indexOf("?");
    return at >= 0 && at < text.length - 1 ? text.slice(at) : "";
}

function parentKeyOf(path) {
    const key = normalizeKey(path);
    if (key === "/") return null;
    // a "/" inside a query belongs to the query, not to the path (?file=../../etc/passwd is one row)
    const queryAt = key.indexOf("?");
    const lastSlash = (queryAt === -1 ? key : key.slice(0, queryAt)).lastIndexOf("/");
    return lastSlash <= 0 ? "/" : key.slice(0, lastSlash);
}

// The relative segment a Results/TREE row actually displays next to its own
// indentation -- never a leading "/" (the row's own nesting already shows
// where it sits, a leading slash was never needed to read it), a trailing
// "/" only when `isDirectory` (explicit request, correcting an earlier
// version that always added a leading slash and never added a trailing
// one).
function computeDisplaySegment(rawPath, parentPath, isDirectory) {
    const fullKey = normalizeKey(rawPath);
    let segment;
    if (parentPath !== null) {
        const parentKey = normalizeKey(parentPath);
        const prefix = parentKey === "/" ? "/" : `${parentKey}/`;
        segment = fullKey.startsWith(prefix) ? fullKey.slice(prefix.length) : fullKey.replace(/^\/+/, "");
    } else {
        segment = fullKey === "/" ? "" : fullKey.replace(/^\/+/, "");
    }
    if (isDirectory && segment && !segment.endsWith("/")) segment += "/";
    return segment || "/";
}

// Real-`tree`-command-style connector prefix for one hierarchy row --
// "├── " for a sibling with more siblings still to come after it, "└── "
// for the last one at its own level; "│   "/"    " (blank) continue or stop
// a vertical line through each ANCESTOR level, depending on whether that
// ancestor itself still had more siblings coming after it. depth 0 (a
// top-level row) gets no connector at all -- matches a real `tree`
// command's own root-relative style, and Results in particular has no
// single real root row to hang a connector off of. Rendered as plain text
// in a monospace span (see .tree-connector in styles.css) so the box-
// drawing characters actually line up vertically across rows -- a
// proportional font would misalign them.
function treeConnectorFor(depth, prefix, isLast) {
    return depth === 0 ? "" : `${prefix}${isLast ? "└── " : "├── "}`;
}
function treeChildPrefixFor(depth, prefix, isLast) {
    return depth === 0 ? "" : `${prefix}${isLast ? "    " : "│   "}`;
}

// Splits a connector string (built from the two functions above) into its
// individual 4-char units and appends one span per unit, instead of one
// span for the whole string. Real, reported bug this fixes: when a row's
// own path text wraps onto 2-3 display lines (long filename), the vertical
// "│" line of an ancestor that still has more siblings coming used to only
// show up alongside the row's FIRST display line -- .tree-connector was a
// single, naturally one-line-tall span, so there was nothing drawing that
// line down through the row's own 2nd/3rd wrapped lines, leaving a visible
// gap (see docs/identacion.png, explicit request to fix). Every unit that
// continues an ancestor's line downward (starts with "│") gets the
// "tree-connector-line" modifier class -- CSS (.tree-connector-line) gives
// it `align-self: stretch` (so it actually grows to the row's full,
// possibly-wrapped height, via .tree-path-prefix's own align-items), hides
// the glyph CHARACTER (color: transparent -- the text itself stays in the
// DOM so this unit's own width/the monospace grid is unaffected) and draws
// a pseudo-element line for the WHOLE height instead, line 1 included.
// Real, reported follow-up bug this fixes: the first version kept the
// glyph for line 1 and only used the pseudo-element line underneath it,
// so line 1 (glyph+line together) read as normal weight while every
// wrapped line below was the thin pseudo-element alone -- on a more
// deeply nested ancestor column in particular, that read as "only the
// first column actually continues, the inner ones still cut off". Every
// line of every continuing column, at any depth, is now the exact same
// element at the exact same thickness -- see .tree-connector-line's own
// comment in styles.css. Blank ("    ") ancestor units and the row's own
// final "├── "/"└── " unit (nothing needs to visually continue below
// THIS row's own branch glyph -- the next sibling row draws its own,
// fresh) are left exactly as before, plain text.
// The expand/collapse arrow of a Results/Tree row sits in its own slot just LEFT of the row's own branch
// ("▾ ├── checkout/"), never between the branch and the name: with the arrow after the branch, a name with
// children started further right than its siblings and read as if it were inside them (real, reported).
// It overlaps the blank end of the unit before it (or, for the first two levels, the gutter every prefix
// has on its left), so it takes no width and every name starts right after its branch, arrow or not.
function placeExpandArrow(pathPrefix, arrow) {
    arrow.classList.add("tree-expand-slot");
    const units = pathPrefix.querySelectorAll(".tree-connector");
    const own = units[units.length - 1];
    if (own) pathPrefix.insertBefore(arrow, own);
    else pathPrefix.appendChild(arrow);
}

// Status / size with "*" as a wildcard for one character: "4**" matches 403 and 404, "1*KB" matches 12KB.
// Case-insensitive, whole value. Used by Results' Filters and by the Hide rules (the reports have a copy).
function wildcardMatch(pattern, value) {
    const p = String(pattern || "").trim().toLowerCase();
    const v = String(value == null ? "" : value).trim().toLowerCase();
    if (p.length !== v.length) return false;
    for (let i = 0; i < p.length; i += 1) {
        if (p[i] !== "*" && p[i] !== v[i]) return false;
    }
    return true;
}

function appendConnectorUnits(pathPrefix, connector) {
    if (!connector) return;
    const units = connector.match(/.{1,4}/g) || [];
    units.forEach((unit, i) => {
        const continues = i < units.length - 1 && unit.charAt(0) === "│";
        // The row's own branch is drawn by CSS too, not by the font's "├"/"└" glyphs: each glyph has its own
        // stroke, and "└" started a few pixels higher than "├" (real, reported). Same box, same top, always.
        const branch = unit.charAt(0) === "├" ? " tree-branch tree-branch-tee" : unit.charAt(0) === "└" ? " tree-branch tree-branch-elbow" : "";
        pathPrefix.appendChild(h("span", {
            class: continues ? "tree-connector tree-connector-line" : `tree-connector${branch}`,
            text: unit,
        }));
    });
}

// Builds a full ancestor-aware hierarchy from a flat list of items
// (Results rows or TREE nodes), synthesizing a lightweight placeholder for
// every intermediate path segment that has no real item of its own --
// fuzzing straight at /a/b/c (skipping /a and /a/b, neither independently
// discovered/added) used to render one flat "/a/b/c/..." row per result;
// now /c nests under a synthetic, expandable /a/b under a synthetic,
// expandable /a (explicit user request). Only ever groups the rest of the
// tree under root ("/") when root is a REAL item, not a synthetic
// placeholder for it -- TREE's root always is (tree_service.list_nodes
// auto-creates it), and explicit user request is that it's the parent of
// everything else there; Results has no real "/" item in practice, so this
// stays scoped to TREE without a separate check.
//
// `makeSynthetic(path)` builds whatever shape of placeholder item the
// caller's own row-renderer expects for a path that was never actually
// discovered/added -- Results and TREE each pass their own.
//
// Returns { childrenOf: Map(key -> [node, ...]), topLevel: [node, ...] },
// each node shaped { key, path, items: [item, ...], synthetic }.
function buildPathHierarchy(items, makeSynthetic, sort = null, extraKeys = []) {
    // Two raw items can normalize to the same key -- verified against a
    // real dirsearch run: both "/admin" (a 301 redirect stub) and "/admin/"
    // (the actual 200 hit) are separate, genuinely distinct results. Real,
    // reported data-loss bug this fixes (2026-09-25): this used to keep
    // only ONE of them (preferring the non-redirect), silently discarding
    // whichever lost that tie-break forever -- "the tool must show
    // ALL the results". Every item reaching this function survives now
    // (callers are responsible for their own exact-duplicate dedup before
    // calling this -- see addResults' own comment), grouped into `items`
    // (plural) per node instead of picking a single winner. `primary` (the
    // non-redirect one when there is one, matching the old tie-break) is
    // still used for whatever needs exactly one representative for this
    // node's OWN identity -- its displayed path/segment, its children's
    // parent link -- never for deciding what's shown, only what this
    // position in the tree is "called".
    const itemsByKey = new Map();
    for (const item of items) {
        const key = normalizeKey(item.path);
        if (!itemsByKey.has(key)) itemsByKey.set(key, []);
        itemsByKey.get(key).push(item);
    }

    const allKeys = new Set();
    for (const key of itemsByKey.keys()) {
        let k = key;
        while (k && k !== "/") {
            allKeys.add(k);
            k = parentKeyOf(k);
        }
    }
    // Places that must be drawn although no item sits there (a fuzzed folder with no result of its own).
    for (const extra of extraKeys) {
        let k = normalizeKey(extra);
        while (k && k !== "/") {
            allKeys.add(k);
            k = parentKeyOf(k);
        }
    }
    // A REAL item can itself be at root (TREE's own root node, always
    // present -- see tree_service.list_nodes) -- the walk-up above never
    // adds "/" (that's the "never group under root" rule for OTHER items'
    // ancestors), so add it explicitly here, only when a real item exists
    // there. It naturally ends up in topLevel below (parentKeyOf("/") is
    // null).
    if (itemsByKey.has("/")) allKeys.add("/");

    const nodesByKey = new Map();
    for (const key of allKeys) {
        const real = itemsByKey.get(key);
        if (real) {
            const primary = pickPrimaryItem(real);
            // A TREE item the server marked synthetic (an implied ancestor that
            // still has its own derived status/fuzz history) stays synthetic --
            // it has no id until an explicit edit promotes it.
            nodesByKey.set(key, { key, path: primary.path, items: real, synthetic: primary.synthetic === true });
        } else {
            nodesByKey.set(key, { key, path: key, items: [makeSynthetic(key)], synthetic: true });
        }
    }

    const childrenOf = new Map();
    const topLevel = [];
    for (const node of nodesByKey.values()) {
        const parentKey = parentKeyOf(node.key);
        // "/" acts as a parent when it's a REAL node (TREE's always-present
        // root -- explicit request: "/" is the parent of everything else,
        // which should nest under it with its own expand/collapse arrow).
        // Never happens for Results (no real "/" item there in practice),
        // so this naturally stays scoped to TREE without a separate check.
        if (parentKey && nodesByKey.has(parentKey)) {
            if (!childrenOf.has(parentKey)) childrenOf.set(parentKey, []);
            childrenOf.get(parentKey).push(node);
        } else {
            topLevel.push(node);
        }
    }
    // Siblings only (see the sorting helpers above): by the chosen column when there is one, empty
    // values last whichever the direction, ties and the default order by path.
    // A node with no value of its own (an implied parent such as a fuzzed folder with no answer of its own) is empty:
    // it goes last like any other empty value. Real, reported: it used to borrow its smallest/largest descendant's
    // value, so "cl/" (no size) sat at the top and its expanded 21KB children read as smaller than the 2KB below.
    // Sorting by Status/Size: "/x" (a 301 stub) and "/x/" share one position, but each is sorted by ITS OWN value.
    // The one that does not carry the children (see appendHierarchyRows: the "x/" spelling carries them) becomes a
    // row of its own among its siblings. Real, reported (BUG-035): the 301 stayed glued to its 200 twin, so it
    // showed up between the 200s. Without a sort they stay together, as before.
    if (sort) {
        const carrierFirst = (list) => list.slice().sort((a, b) => Number(b.path.endsWith("/")) - Number(a.path.endsWith("/")));
        for (const node of [...nodesByKey.values()]) {
            if (node.items.length < 2) continue;
            const [carrier, ...twins] = carrierFirst(node.items);
            node.items = [carrier];
            const siblings = childrenOf.get(parentKeyOf(node.key)) && nodesByKey.has(parentKeyOf(node.key))
                ? childrenOf.get(parentKeyOf(node.key))
                : topLevel;
            twins.forEach((item, i) => {
                siblings.push({ key: `${node.key}\u0001twin${i}`, path: item.path, items: [item], synthetic: false, twinOf: node.key });
            });
        }
    }
    const sortValueMemo = new Map();
    const nodeSortValue = (node) => {
        if (!sort) return null;
        if (sortValueMemo.has(node.key)) return sortValueMemo.get(node.key);
        let value = itemSortValue(pickPrimaryItem(node.items), sort.column);
        if (value === null) {
            for (const item of node.items) {
                value = itemSortValue(item, sort.column);
                if (value !== null) break;
            }
        }
        sortValueMemo.set(node.key, value);
        return value;
    };
    const compareSiblings = (a, b) => {
        if (sort) {
            const va = nodeSortValue(a), vb = nodeSortValue(b);
            if (va !== vb) {
                if (va === null) return 1;
                if (vb === null) return -1;
                return (va - vb) * sort.dir;
            }
        }
        return a.path.localeCompare(b.path);
    };
    for (const list of childrenOf.values()) list.sort(compareSiblings);
    topLevel.sort(compareSiblings);

    return { childrenOf, topLevel };
}

// Shown to the left of the settings gear, muted -- purely informational,
// no click behavior. This just displays whatever backend/api/settings.py's
// /api/version endpoint reads from app/VERSION.
async function loadAppVersion() {
    try {
        const { version } = await api("/api/version");
        document.getElementById("app-version").textContent = `v${version}`;
    } catch (e) { /* purely cosmetic -- never block the app over this */ }
}

// Left/Right at the edge of a text field moves to the neighbouring field of the same row or form
// (Status > Size > Parent path, a new target's name > URL...); at the first/last one nothing happens.
// Inside the text the arrows still move the caret as usual.
const ARROW_NAV_TYPES = new Set(["text", "search", "number", "url", "email", "password", ""]);
document.addEventListener("keydown", (e) => {
    if ((e.key !== "ArrowLeft" && e.key !== "ArrowRight") || e.shiftKey || e.ctrlKey || e.altKey || e.metaKey) return;
    const el = e.target;
    const isField = (f) => f instanceof HTMLTextAreaElement || (f instanceof HTMLInputElement && ARROW_NAV_TYPES.has(f.type));
    if (!isField(el)) return;
    const row = el.closest("form, .inline-form, .filter-add-form");
    if (!row) return;
    const fields = [...row.querySelectorAll("input, textarea")].filter((f) => isField(f) && !f.disabled && f.offsetParent !== null);
    const index = fields.indexOf(el);
    const forward = e.key === "ArrowRight";
    const next = fields[index + (forward ? 1 : -1)];
    if (index < 0 || !next) return;
    let start = null;
    let end = null;
    try { start = el.selectionStart; end = el.selectionEnd; } catch (err) { /* number fields have no caret */ }
    if (start !== null && (start !== end || (forward ? end !== el.value.length : start !== 0))) return;
    e.preventDefault();
    next.focus();
    try {
        const caret = forward ? 0 : next.value.length;
        next.setSelectionRange(caret, caret);
    } catch (err) { /* number fields have no caret */ }
});

window.addEventListener("hashchange", () => ensurePrefs().then(render));
window.addEventListener("DOMContentLoaded", () => ensurePrefs().then(render));
window.addEventListener("DOMContentLoaded", setupSettingsMenu);
window.addEventListener("DOMContentLoaded", loadAppVersion);

// ---- Settings (header gear) ---------------------------------------------

const SETTINGS_PAGES = [
    {
        id: "browser",
        title: "Browser for opening results",
        desc: "Choose which browser opens a result's URL when you click it",
    },
    {
        id: "output-filename",
        title: "Output filenames",
        desc: "Naming pattern for each job's raw dirsearch output file (.txt)",
    },
    {
        id: "default-extensions",
        title: "Default extensions (Force extensions)",
        desc: "What dirsearch uses when Force extensions is on but a fuzz picks none",
    },
    {
        id: "wordlists-dir",
        title: "Wordlists folder",
        desc: "Folder the New Fuzz wordlist picker browses; use your own instead of the bundled one",
    },
    {
        id: "fuzz-keyword",
        title: "Fuzz word",
        desc: "The word that marks where the wordlist goes inside a New Fuzz path",
    },
    {
        id: "port",
        title: "Desktop app port",
        desc: "Custom local port the app listens on, instead of the built-in default",
    },
    {
        id: "ui-zoom",
        title: "Display zoom",
        desc: "Make the whole app bigger or smaller (Linux)",
        onlyWhenZoomSupported: true,
    },
    {
        id: "updates",
        title: "Updates",
        desc: "Check for a newer version and update in place; your projects are kept",
    },
];

function setupSettingsMenu() {
    const btn = document.getElementById("settings-btn");
    const panel = document.getElementById("settings-panel");

    // Any click that starts inside the panel must never reach the
    // "click outside closes it" listener below -- without this, clicking
    // "back" replaced panel's content (via innerHTML) *before* the click
    // finished bubbling, so by the time the document-level listener ran,
    // the original target (the back button) was already detached from the
    // DOM, panel.contains(target) came back false, and the whole panel
    // closed instead of just going back to the menu.
    panel.addEventListener("click", (e) => e.stopPropagation());

    // Display zoom only exists on Linux (Windows follows the system scaling by itself): the
    // backend says which one this is. The menu is rebuilt on every open, so a reply that
    // arrives after startup is picked up the first time the gear is clicked.
    let zoomSupported = false;
    api("/api/settings/ui-zoom").then((d) => { zoomSupported = !!d.supported; }).catch(() => {});

    // Things found at start-up (a settings file that had to be restored, a busy port): the gear shows a
    // red dot while there is any, and the menu / the port page say what happened.
    // A notice stops being listed once it has been shown: the dot on the gear goes away when everything pending
    // has been seen (the menu shows the general ones, the port page shows the port one).
    let notices = [];
    async function refreshNotices() {
        try { notices = await api("/api/notices"); } catch (e) { notices = []; }
        btn.classList.toggle("has-notice", notices.length > 0);
    }
    async function markNoticeSeen(id) {
        try { await api(`/api/notices/${id}/seen`, { method: "POST" }); } catch (e) { /* shown again next time */ }
        notices = notices.filter((n) => n.id !== id);
        btn.classList.toggle("has-notice", notices.length > 0);
    }
    refreshNotices();
    const noticeFor = (id) => notices.find((n) => n.id === id);

    function renderMenu() {
        panel.innerHTML = "";
        panel.appendChild(h("h3", { text: "Settings" }));
        for (const notice of notices) {
            if (notice.id === "port") continue;  // shown on the port page itself, with a dot on its entry
            const banner = h("div", { class: "notice-banner", role: "alert" });
            banner.innerHTML = WARNING_ICON_SVG;
            banner.appendChild(h("span", { text: notice.message }));
            panel.appendChild(banner);
        }
        const list = h("div", { class: "settings-menu-list" });
        for (const page of SETTINGS_PAGES) {
            if (page.onlyWhenZoomSupported && !zoomSupported) continue;
            const item = h("button", { type: "button", class: "settings-menu-item" }, [
                h("span", { class: "label-group" }, [
                    h("span", { class: "title" }, [
                        document.createTextNode(page.title),
                        page.id === "port" && noticeFor("port") ? h("span", { class: "notice-dot", title: "The port is busy" }) : null,
                    ]),
                    h("span", { class: "desc", text: page.desc }),
                ]),
                h("span", { class: "chevron", text: "›" }),
            ]);
            item.addEventListener("click", () => renderPage(page.id));
            list.appendChild(item);
        }
        panel.appendChild(list);
    }

    function pageHeader(title) {
        const backBtn = h("button", { type: "button", class: "settings-back-btn", title: "Back", text: "←" });
        backBtn.addEventListener("click", renderMenu);
        panel.appendChild(h("div", { class: "settings-back-row" }, [backBtn, h("h3", { text: title })]));
    }

    // Each render*Page() below is the single owner of panel's content for
    // that page: it clears panel itself, fetches its own data, then builds
    // -- no shared "clear + loading placeholder" step here, so there is
    // never a moment where two renders' output could land in panel at once.
    async function renderPage(pageId) {
        const page = SETTINGS_PAGES.find((p) => p.id === pageId);
        try {
            if (pageId === "browser") await renderBrowserPage();
            else if (pageId === "output-filename") await renderOutputFilenamePage();
            else if (pageId === "port") await renderPortPage();
            else if (pageId === "ui-zoom") await renderZoomPage();
            else if (pageId === "default-extensions") await renderDefaultExtensionsPage();
            else if (pageId === "wordlists-dir") await renderWordlistsDirPage();
            else if (pageId === "fuzz-keyword") await renderFuzzKeywordPage();
            else if (pageId === "updates") renderUpdatesPage();
        } catch (err) {
            panel.innerHTML = "";
            pageHeader(page.title);
            panel.appendChild(h("div", { class: "error-banner", text: err.message }));
        }
    }

    async function renderBrowserPage() {
        // Detection touches the filesystem and can take a moment (cold disk
        // cache, slow mounts) -- show that something is happening instead of
        // leaving the previous page's content frozen until it finishes.
        panel.innerHTML = "";
        pageHeader("Browser for opening results");
        panel.appendChild(h("div", { class: "loading-label", text: "Detecting installed browsers…" }));

        const data = await api("/api/settings/browser");

        panel.innerHTML = "";
        pageHeader("Browser for opening results");

        // Only browsers OptiFuzz actually found on this machine right now
        // are listed -- never a fixed catalog of names that may not apply
        // to this install.
        const options = [{ name: "System default browser", path: null }, ...data.detected];
        for (const opt of options) {
            const isSelected = data.configured_path === opt.path;
            const row = h("div", { class: `browser-option${isSelected ? " selected" : ""}` }, [
                h("span", { text: isSelected ? "✓" : "" }),
                h("div", {}, [
                    document.createTextNode(opt.name),
                    opt.path ? h("div", { class: "path", text: opt.path }) : null,
                ]),
            ]);
            row.addEventListener("click", async () => {
                try {
                    await api("/api/settings/browser", { method: "PUT", body: JSON.stringify({ browser_path: opt.path }) });
                    await renderPage("browser");
                } catch (err) {
                    alert(`Could not save: ${err.message}`);
                }
            });
            panel.appendChild(row);
        }

        if (!data.detected.length) {
            panel.appendChild(h("div", {
                class: "not-detected-label",
                text: "No browsers detected on this machine. Set a custom path below, "
                    + "or rely on the system default.",
            }));
        }

        const knownPaths = new Set(options.map((o) => o.path));
        const isCustomConfigured = data.configured_path && !knownPaths.has(data.configured_path);
        const customInput = h("input", {
            placeholder: "Custom browser executable path…",
            value: isCustomConfigured ? data.configured_path : "",
        });
        const customError = h("div", { class: "field-error", hidden: "hidden" });
        const customBtn = h("button", {
            type: "button",
            class: isCustomConfigured ? "primary" : "",
            text: isCustomConfigured ? "✓ In use" : "Use",
        });
        customBtn.addEventListener("click", async () => {
            const value = customInput.value.trim();
            if (!value) return;
            customError.hidden = true;
            customBtn.disabled = true;
            customBtn.textContent = "Checking…";
            try {
                // The backend actually validates this is a real, launchable
                // executable for this OS (Windows: .exe with a PE header;
                // Linux: execute bit plus an ELF/shebang header)
                // before saving it -- never trusted blindly.
                await api("/api/settings/browser", { method: "PUT", body: JSON.stringify({ browser_path: value }) });
                await renderPage("browser");
            } catch (err) {
                customBtn.disabled = false;
                customBtn.textContent = "Use";
                customError.textContent = `Could not use this path: ${err.message}`;
                customError.hidden = false;
            }
        });
        panel.appendChild(h("div", { class: "custom-path-row" }, [customInput, customBtn]));
        panel.appendChild(customError);
    }

    function renderUpdatesPage() {
        panel.innerHTML = "";
        pageHeader("Updates");
        panel.appendChild(h("div", {
            class: "hint",
            text: "Downloads the latest version from the repository you installed from and refreshes the "
                + "dependencies. Your projects, targets, jobs and wordlists are kept. Running and queued jobs "
                + "are paused when you update; resume them once OptiFuzz has restarted.",
        }));
        const result = h("div", { class: "hint" });
        // Filled in by the check (it knows whether this is the desktop app, which can restart itself).
        const restartNote = h("div", { class: "hint", hidden: "hidden" });
        const checkBtn = h("button", { type: "button", text: "Check for updates" });
        const updateBtn = h("button", { type: "button", class: "primary", text: "Update now", hidden: "hidden" });
        const busy = (btn, label) => { checkBtn.disabled = true; updateBtn.disabled = true; btn.textContent = label; };
        checkBtn.addEventListener("click", async () => {
            busy(checkBtn, "Checking…");
            updateBtn.hidden = true;
            restartNote.hidden = true;
            try {
                const s = await api("/api/update/check");
                if (!s.behind) result.textContent = `You are up to date (v${s.current}).`;
                else if (s.can_update) {
                    result.textContent = `v${s.latest} is available (you have v${s.current}).`;
                    updateBtn.hidden = false;
                    restartNote.replaceChildren(h("strong", {
                        text: s.can_restart
                            ? "When the update finishes, OptiFuzz restarts by itself."
                            : "When the update finishes, close and reopen OptiFuzz to start using it.",
                    }));
                    restartNote.hidden = false;
                } else {
                    result.textContent = `v${s.latest} is available, but this copy has local changes `
                        + "(modified files or its own commits), so it cannot be updated automatically.";
                }
            } catch (err) {
                result.textContent = `Could not check: ${err.message}`;
            }
            checkBtn.disabled = false; updateBtn.disabled = false; checkBtn.textContent = "Check for updates";
        });
        updateBtn.addEventListener("click", async () => {
            busy(updateBtn, "Updating…");
            try {
                const s = await api("/api/update/apply", { method: "POST" });
                const pausedNote = s.paused_jobs ? ` ${s.paused_jobs} job(s) were paused; resume them once it is back.` : "";
                updateBtn.hidden = true;
                restartNote.hidden = true;
                if (!s.updated) {
                    result.textContent = "Already up to date.";
                } else if (s.can_restart) {
                    result.textContent = `Updated to v${s.current}. Restarting OptiFuzz…${pausedNote}`;
                    try {
                        await api("/api/update/restart", { method: "POST" });
                        return; // the window closes by itself in a moment and the new copy opens
                    } catch (err) {
                        result.textContent = `Updated to v${s.current}, but OptiFuzz could not restart itself `
                            + `(${err.message}). Close and reopen it to start using the new version.${pausedNote}`;
                    }
                } else {
                    result.textContent = `Updated to v${s.current}. Close and reopen OptiFuzz to start using it.${pausedNote}`;
                }
            } catch (err) {
                result.textContent = `Update failed: ${err.message}`;
                updateBtn.disabled = false;
            }
            checkBtn.disabled = false; updateBtn.textContent = "Update now";
        });
        panel.appendChild(h("div", { class: "field-row" }, [checkBtn, updateBtn]));
        panel.appendChild(restartNote);
        panel.appendChild(result);
    }

    async function renderOutputFilenamePage() {
        const data = await api("/api/settings/output-filename-template");

        panel.innerHTML = "";
        pageHeader("Output filenames");
        panel.appendChild(h("div", {
            class: "hint",
            text: "Placeholders: {target} (target name), {port}, {path} (fuzzed path, slashes become "
                + "underscores). A job id is always added at the end so two jobs never overwrite each other's "
                + "file. Applies to jobs created from now on. Leave it empty to use the default.",
        }));

        // The default is shown as the input's placeholder (like the other settings), never as a value:
        // only what you type is saved, and it is kept across restarts and updates.
        const input = h("input", { placeholder: data.default_template, value: data.configured || "" });
        const preview = h("div", { class: "hint", text: `Example: ${data.example}` });
        const saveBtn = h("button", { type: "button", class: "primary", text: "Save" });
        saveBtn.addEventListener("click", async () => {
            try {
                const result = await api("/api/settings/output-filename-template", {
                    method: "PUT",
                    body: JSON.stringify({ template: input.value.trim() }),
                });
                input.value = result.configured || "";
                preview.textContent = `Example: ${result.example}`;
            } catch (err) {
                alert(`Could not save: ${err.message}`);
            }
        });
        panel.appendChild(h("div", { class: "field-row" }, [input, saveBtn]));
        panel.appendChild(preview);
        panel.appendChild(h("div", {
            class: "hint",
            text: "Tip: avoid {path}. A long fuzzed path makes a very long file name, and on Windows such "
                + "files can fail to extract after being zipped (7-Zip handles them).",
        }));
    }

    async function renderPortPage() {
        const data = await api("/api/settings/port");

        panel.innerHTML = "";
        pageHeader("Desktop app port");
        panel.appendChild(h("div", {
            class: "hint",
            text: "The local port OptiFuzz listens on. "
                + "Takes effect the next time you restart OptiFuzz.",
        }));

        // This copy could not start on the port that was wanted: say which one it uses instead.
        const portNotice = noticeFor("port");
        if (portNotice) {
            const banner = h("div", { class: "notice-banner", role: "alert" });
            banner.innerHTML = WARNING_ICON_SVG;
            // Built from the port this window is really connected to, so the message and the placeholder below
            // can never name different ports.
            const inUse = data.running_port || portNotice.using;
            const which = portNotice.chosen_by_user ? "The port you chose" : "The default port";
            const text = portNotice.wanted
                ? `${which} (${portNotice.wanted}) is busy, so OptiFuzz is using ${inUse} instead. `
                    + "Close the program that uses it, or choose another port in Settings."
                : portNotice.message;
            banner.appendChild(h("span", { text }));
            panel.appendChild(banner);
            markNoticeSeen("port");  // shown: the dot on the gear and on this entry go away
        }

        const input = h("input", {
            type: "number",
            min: "1",
            max: "65535",
            placeholder: String(data.running_port || data.default_port),  // the port really in use
            value: data.configured_port ? String(data.configured_port) : "",
        });
        const fieldError = h("div", { class: "field-error", hidden: "hidden" });
        const saveBtn = h("button", { type: "button", class: "primary", text: "Save" });
        // As soon as a port is typed, check whether it is free: if not, the field turns red and says which
        // port would be used instead (the app never silently picks another one).
        let checkTimer = null;
        async function checkPort() {
            const raw = input.value.trim();
            if (!raw) { clearFieldWarning(input); return; }
            const port = Number(raw);
            if (!Number.isInteger(port) || port < 1 || port > 65535) {
                setFieldWarning(input, "Use a port between 1 and 65535.");
                return;
            }
            try {
                const check = await api(`/api/settings/port/check?port=${port}`);
                if (input.value.trim() !== raw) return;  // edited again while waiting
                if (check.free) clearFieldWarning(input);
                else setFieldWarning(input, `Port ${port} is busy; ${check.alternative} will be used instead.`);
            } catch (err) { /* the check is a hint: saving still validates */ }
        }
        input.addEventListener("input", () => { clearTimeout(checkTimer); checkTimer = setTimeout(checkPort, 350); });
        checkPort();
        saveBtn.addEventListener("click", async () => {
            const raw = input.value.trim();
            const port = raw ? Number(raw) : null;
            fieldError.hidden = true;
            try {
                await api("/api/settings/port", { method: "PUT", body: JSON.stringify({ port }) });
                await renderPage("port");
            } catch (err) {
                fieldError.textContent = `Could not save: ${err.message}`;
                fieldError.hidden = false;
            }
        });
        panel.appendChild(h("div", { class: "field-row" }, [input, saveBtn]));
        panel.appendChild(fieldError);
    }

    async function renderZoomPage() {
        const data = await api("/api/settings/ui-zoom");

        panel.innerHTML = "";
        pageHeader("Display zoom");
        panel.appendChild(h("div", {
            class: "hint",
            text: `Makes the whole app bigger or smaller, in percent (${data.min_percent} to ${data.max_percent}). `
                + "Leave it empty for automatic. It applies right away and is remembered.",
        }));

        const input = h("input", {
            type: "number",
            min: String(data.min_percent),
            max: String(data.max_percent),
            step: "5",
            placeholder: "100",
            value: data.configured_percent ? String(data.configured_percent) : "",
        });
        const fieldError = h("div", { class: "field-error", hidden: "hidden" });
        const saveBtn = h("button", { type: "button", class: "primary", text: "Apply" });
        saveBtn.addEventListener("click", async () => {
            const raw = input.value.trim();
            const percent = raw ? Number(raw) : null;
            fieldError.hidden = true;
            try {
                await api("/api/settings/ui-zoom", { method: "PUT", body: JSON.stringify({ percent }) });
                await renderPage("ui-zoom");
            } catch (err) {
                fieldError.textContent = `Could not apply: ${err.message}`;
                fieldError.hidden = false;
            }
        });
        panel.appendChild(h("div", { class: "zoom-row" }, [input, h("span", { class: "hint", text: "%" }), saveBtn]));
        panel.appendChild(fieldError);
    }

    async function renderDefaultExtensionsPage() {
        const data = await api("/api/settings/default-extensions-fallback");

        panel.innerHTML = "";
        pageHeader("Default extensions (Force extensions)");
        panel.appendChild(h("div", {
            class: "hint",
            text: "When a fuzz's own Extensions field is empty, dirsearch does not use none: it falls back to "
                + "its own default list. That is what OptiFuzz does until you change it here. Leave this "
                + "blank to keep dirsearch's list (like a plain dirsearch run); check the box to use no "
                + "extensions instead, or type your own list.",
        }));

        const useNone = data.configured_value === "";
        const checkbox = h("input", { type: "checkbox" });
        checkbox.checked = useNone;
        const checkboxLabel = h("label", { class: "checkbox-row" }, [checkbox, document.createTextNode(" Use no extensions instead")]);

        const input = h("input", {
            placeholder: data.dirsearch_default,
            value: data.configured_value && data.configured_value !== "" ? data.configured_value : "",
        });
        input.disabled = useNone;
        checkbox.addEventListener("change", () => { input.disabled = checkbox.checked; });

        const fieldError = h("div", { class: "field-error", hidden: "hidden" });
        const saveBtn = h("button", { type: "button", class: "primary", text: "Save" });
        saveBtn.addEventListener("click", async () => {
            const value = checkbox.checked ? "" : (input.value.trim() || null);
            fieldError.hidden = true;
            try {
                const saved = await api("/api/settings/default-extensions-fallback", {
                    method: "PUT", body: JSON.stringify({ value }),
                });
                // Every New Fuzz form on screen follows the new default straight away.
                window.dispatchEvent(new CustomEvent("optifuzz:default-extensions", { detail: effectiveDefaultExtensions(saved) }));
                await renderPage("default-extensions");
            } catch (err) {
                fieldError.textContent = `Could not save: ${err.message}`;
                fieldError.hidden = false;
            }
        });
        panel.appendChild(checkboxLabel);
        panel.appendChild(h("div", { class: "field-row" }, [input, saveBtn]));
        panel.appendChild(fieldError);
    }

    // Same shape as the per-project Outputs mirror folder (buildOutputsMirrorSection):
    // a path input plus the native folder button, saved on change or on pick.
    async function renderWordlistsDirPage() {
        const data = await api("/api/settings/wordlists-dir");

        panel.innerHTML = "";
        pageHeader("Wordlists folder");
        panel.appendChild(h("div", {
            class: "hint",
            text: "The folder the New Fuzz wordlist picker browses. Leave it empty to use the "
                + "wordlists folder that comes with OptiFuzz, or pick a folder you already have. "
                + "Its subfolders show up as groups. OptiFuzz only reads "
                + "from it and never changes it.",
        }));

        const dirInput = h("input", {
            class: "outputs-mirror-input",
            placeholder: data.default_dir,
            value: data.configured_dir || "",
        });
        const fieldError = h("div", { class: "field-error", hidden: "hidden" });

        async function save(newDir) {
            fieldError.hidden = true;
            try {
                const result = await api("/api/settings/wordlists-dir", {
                    method: "PUT", body: JSON.stringify({ dir: newDir }),
                });
                dirInput.value = result.configured_dir || "";
            } catch (err) {
                fieldError.textContent = `Could not save: ${err.message}`;
                fieldError.hidden = false;
            }
        }
        dirInput.addEventListener("change", () => save(dirInput.value.trim()));

        const pickBtn = h("button", { type: "button", class: "outputs-mirror-folder-btn", title: "Choose folder…" });
        pickBtn.innerHTML = FOLDER_ICON_SVG;
        pickBtn.addEventListener("click", async () => {
            if (!window.pywebview || !window.pywebview.api || !window.pywebview.api.pick_folder) {
                alert("The native folder picker is only available inside the OptiFuzz desktop app -- type the path directly instead.");
                return;
            }
            const picked = await window.pywebview.api.pick_folder(dirInput.value.trim() || data.default_dir);
            if (picked) await save(picked);
        });

        panel.appendChild(h("div", { class: "outputs-mirror-row" }, [dirInput, pickBtn]));
        panel.appendChild(fieldError);
    }

    async function renderFuzzKeywordPage() {
        const data = await api("/api/settings/fuzz-keyword");

        panel.innerHTML = "";
        pageHeader("Fuzz word");
        panel.appendChild(h("div", {
            class: "hint",
            text: `Put this word in the path of a New Fuzz to say where the wordlist goes: /api/${data.default}/users `
                + "requests /api/admin/users, /api/backup/users... Without it, the wordlist goes at the end of the path. "
                + "Change the word if a real path of your target already contains it. Leave it empty for the default.",
        }));

        const input = h("input", {
            class: "outputs-mirror-input", placeholder: data.default, value: data.keyword === data.default ? "" : data.keyword,
        });
        const fieldError = h("div", { class: "field-error", hidden: "hidden" });
        async function save() {
            fieldError.hidden = true;
            try {
                const result = await api("/api/settings/fuzz-keyword", {
                    method: "PUT", body: JSON.stringify({ keyword: input.value.trim() }),
                });
                input.value = result.keyword === result.default ? "" : result.keyword;
                window.dispatchEvent(new CustomEvent("optifuzz:fuzz-keyword", { detail: result.keyword }));
            } catch (err) {
                fieldError.textContent = `Could not save: ${err.message}`;
                fieldError.hidden = false;
            }
        }
        input.addEventListener("change", save);
        input.addEventListener("keydown", (e) => { if (e.key === "Enter") save(); });
        panel.appendChild(h("div", { class: "outputs-mirror-row" }, [input]));
        panel.appendChild(fieldError);
    }

    btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const wasHidden = panel.hidden;
        panel.hidden = !panel.hidden;
        if (wasHidden) {
            refreshNotices().then(() => {
                renderMenu();
                // Everything except the port notice is shown in the menu itself, so it counts as seen now.
                for (const notice of [...notices]) if (notice.id !== "port") markNoticeSeen(notice.id);
            });
        }
    });

    document.addEventListener("click", (e) => {
        if (!panel.hidden && !panel.contains(e.target) && e.target !== btn) panel.hidden = true;
    });
}

// ---- Folders (Projects view) -----------------------------------------
//
// A folder only groups projects and other folders in the Projects view; a
// project's own data never moves (backend/services/folder_service.py). A
// project or folder whose folder no longer exists (e.g. its file was damaged)
// is shown at the top level, so nothing becomes unreachable.

async function fetchFolders() {
    try {
        return await api("/api/folders");
    } catch (e) {
        return []; // folders are an organising layer: never block a view on them
    }
}

// The folders from the top level down to `folderId` (itself included); [] for the top level.
function folderChain(folders, folderId) {
    const byId = new Map(folders.map((f) => [f.id, f]));
    const chain = [];
    for (let id = folderId; id && byId.has(id) && chain.length < 100; id = byId.get(id).parent_id) {
        chain.unshift(byId.get(id));
    }
    return chain;
}

// "Projects / Folder / Folder / <rest...>": every part but the last is a link. `rest` items are
// {text, href?} -- the last one is the current page and stays plain text.
function setBreadcrumb(folders, folderId, rest) {
    const parts = [
        { text: "Projects", href: "#/" },
        ...folderChain(folders, folderId).map((f) => ({ text: f.name, href: `#/folders/${f.id}` })),
        ...rest,
    ];
    pendingBreadcrumb = parts;
}

// The path in the top bar changes in ONE step, together with the page it belongs to (render() paints
// it at the swap): it is never emptied or half-built while the new view is still loading.
let pendingBreadcrumb = null;

function paintBreadcrumb(parts) {
    const nodes = [];
    parts.forEach((part, i) => {
        if (i) nodes.push(" / ");
        nodes.push(part.href && i < parts.length - 1 ? h("a", { href: part.href, text: part.text }) : part.text);
    });
    breadcrumb.replaceChildren(...nodes);
}

// Only one "Move to..." dropdown open at a time.
let openMovePopup = null;

// The dropdown behind a card's "Move": the tree of folders (projects are listed dimmed, for context)
// to pick where the item goes, and a Move button. `blockedFolderIds`: folders that cannot be chosen
// (a folder being moved, and everything inside it).
function buildMovePicker({ folders, projects, blockedFolderIds, currentFolderId, onMove }) {
    const byId = new Map(folders.map((f) => [f.id, f]));
    const parentOf = (f) => (byId.has(f.parent_id) ? f.parent_id : "");
    const folderOfProject = (p) => (byId.has(p.folder_id) ? p.folder_id : "");
    const byName = (a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
    let selected = null; // chosen folder id ("" = top level); null = nothing chosen yet
    const expanded = new Set();
    for (let id = currentFolderId, guard = 0; id && byId.has(id) && guard < 100; id = byId.get(id).parent_id, guard++) {
        expanded.add(id);
    }

    const tree = h("div", { class: "wordlist-tree move-tree" });
    const moveBtn = h("button", { class: "primary", type: "button", text: "Move" });
    moveBtn.disabled = true;
    const popup = h("div", { class: "move-popup", hidden: "hidden" }, [
        h("div", { class: "move-title", text: "Move to…" }),
        tree,
        h("div", { class: "move-footer" }, [moveBtn]),
    ]);
    popup.addEventListener("click", (e) => e.stopPropagation()); // never also opens the card underneath

    function row(depth, label, { icon, selectable, folderId, arrow }) {
        const el = h("div", { class: `move-row${selectable ? "" : " disabled"}${selectable && selected === folderId ? " selected" : ""}` });
        el.style.paddingLeft = `${10 + depth * 14}px`;
        el.appendChild(arrow || h("span", { class: "move-arrow" }));
        if (icon) {
            const iconEl = h("span", { class: "folder-card-icon" });
            iconEl.innerHTML = FOLDER_ICON_SVG;
            el.appendChild(iconEl);
        }
        el.appendChild(h("span", { class: "move-label", text: label }));
        if (selectable && folderId === currentFolderId) el.appendChild(h("span", { class: "move-here", text: "(current)" }));
        if (selectable) el.addEventListener("click", () => { selected = folderId; refresh(); });
        return el;
    }

    function renderLevel(parentId, depth) {
        for (const f of folders.filter((x) => parentOf(x) === parentId).sort(byName)) {
            const blocked = blockedFolderIds.has(f.id);
            const hasKids = folders.some((x) => parentOf(x) === f.id) || projects.some((p) => folderOfProject(p) === f.id);
            let arrow = null;
            if (hasKids && !blocked) {
                arrow = h("span", { class: "move-arrow clickable", text: expanded.has(f.id) ? "▾" : "▸" });
                arrow.addEventListener("click", (e) => {
                    e.stopPropagation();
                    if (expanded.has(f.id)) expanded.delete(f.id);
                    else expanded.add(f.id);
                    refresh();
                });
            }
            tree.appendChild(row(depth, f.name, { icon: true, selectable: !blocked, folderId: f.id, arrow }));
            if (!blocked && expanded.has(f.id)) renderLevel(f.id, depth + 1);
        }
        for (const p of projects.filter((x) => folderOfProject(x) === parentId).sort(byName)) {
            tree.appendChild(row(depth, p.name, { icon: false, selectable: false }));
        }
    }

    function refresh() {
        tree.innerHTML = "";
        tree.appendChild(row(0, "Projects (top level)", { icon: false, selectable: true, folderId: "" }));
        renderLevel("", 1);
        moveBtn.disabled = selected === null || selected === currentFolderId;
    }

    moveBtn.addEventListener("click", async () => {
        moveBtn.disabled = true;
        try {
            await onMove(selected);
        } catch (err) {
            alert(`Could not move: ${err.message}`);
            moveBtn.disabled = false;
        }
    });

    function close() {
        popup.hidden = true;
        if (openMovePopup === popup) openMovePopup = null;
    }
    function open() {
        if (openMovePopup && openMovePopup !== popup) openMovePopup.hidden = true;
        selected = null;
        refresh();
        popup.hidden = false;
        openMovePopup = popup;
    }
    function onDocumentClick(e) {
        if (!document.body.contains(popup)) {
            document.removeEventListener("click", onDocumentClick);
            return;
        }
        if (!popup.hidden && !popup.contains(e.target)) close();
    }
    document.addEventListener("click", onDocumentClick);

    return { element: popup, open, close };
}

// ---- Projects -------------------------------------------------------

async function renderProjects(folderId = "") {
    pendingBreadcrumb = [{ text: "Projects" }]; // the top level: the current page, so not a link (a folder sets its own below)
    // In parallel: the view is only as slow as the slowest request, not their sum.
    const [projectsList, damagedAll, folders] = await Promise.all([api("/api/projects"), fetchDamaged(), fetchFolders()]);
    let projects = projectsList;
    const damagedProjects = damagedAll.filter((d) => d.kind === "project");
    if (folderId && !folders.some((f) => f.id === folderId)) {
        history.replaceState(null, "", "#/"); // that folder is gone: back to the top level
        folderId = "";
    }
    if (folderId) setBreadcrumb(folders, folderId, []);
    const folderIds = new Set(folders.map((f) => f.id));
    const projectFolder = (p) => (folderIds.has(p.folder_id) ? p.folder_id : "");
    const folderParent = (f) => (folderIds.has(f.parent_id) ? f.parent_id : "");

    // novalidate: the submit handler already does its own manual empty
    // check below -- without this, the browser's own constraint-validation
    // popup ("Please fill out this field", localized to the OS/browser
    // language) would show instead, which can't be restyled and doesn't
    // match the rest of the app's always-English UI.
    const form = h("form", { class: "inline-form", novalidate: "novalidate", onsubmit: async (e) => {
        e.preventDefault();
        const input = form.querySelector("input");
        const name = input.value.trim();
        if (!name) {
            setFieldWarning(input, "Enter a name for the project.");
            return;
        }
        try {
            await api("/api/projects", { method: "POST", body: JSON.stringify({ name, folder_id: folderId }) });
        } catch (err) {
            setFieldWarning(input, err.message);
            return;
        }
        render();
    } }, [
        h("input", { class: "new-item-input", placeholder: "New project/folder name", maxlength: String(MAX_NAME_LENGTH) }),
        h("button", { class: "primary", type: "submit", text: "+ New Project" }),
        h("button", { class: "folder-btn", type: "button", text: "+ New folder", onclick: async () => {
            const input = form.querySelector("input");
            const name = input.value.trim();
            if (!name) {
                setFieldWarning(input, "Enter a name for the folder.");
                return;
            }
            try {
                await api("/api/folders", { method: "POST", body: JSON.stringify({ name, parent_id: folderId }) });
            } catch (err) {
                setFieldWarning(input, err.message);
                return;
            }
            render();
        } }),
    ]);

    const { element: searchInputEl, input: searchInput } = buildSearchInput({ class: "search-input projects-search", placeholder: "Search projects/folders…" });
    const gridBox = h("div", {});

    function countsText(id) {
        const nFolders = folders.filter((f) => folderParent(f) === id).length;
        const nProjects = projects.filter((p) => projectFolder(p) === id).length;
        const parts = [];
        if (nFolders) parts.push(`${nFolders} folder${nFolders === 1 ? "" : "s"}`);
        if (nProjects) parts.push(`${nProjects} project${nProjects === 1 ? "" : "s"}`);
        return parts.join(" · ") || "Empty";
    }

    // Everything below this folder: it cannot be moved into any of it.
    function folderAndDescendants(id) {
        const out = new Set([id]);
        let grew = true;
        while (grew) {
            grew = false;
            for (const f of folders) {
                if (!out.has(f.id) && out.has(folderParent(f))) { out.add(f.id); grew = true; }
            }
        }
        return out;
    }

    function folderCard(f) {
        const { element: nameEl, startEdit } = buildEditableName("span", f.name, async (newName) => {
            await api(`/api/folders/${f.id}`, { method: "PATCH", body: JSON.stringify({ name: newName }) });
            f.name = newName;
        });
        const picker = buildMovePicker({
            folders, projects, blockedFolderIds: folderAndDescendants(f.id), currentFolderId: folderParent(f),
            onMove: async (target) => {
                await api(`/api/folders/${f.id}/move`, { method: "POST", body: JSON.stringify({ folder_id: target }) });
                render();
            },
        });
        const [menuBtn, menu] = buildCardMenu(
            async () => {
                try {
                    await api(`/api/folders/${f.id}`, { method: "DELETE" });
                    render();
                } catch (err) {
                    alert(`Could not delete folder: ${err.message}`);
                }
            },
            async () => startEdit(),
            () => picker.open(),
            "Delete this folder? Only an empty folder can be deleted.",
        );
        const icon = h("span", { class: "folder-card-icon" });
        icon.innerHTML = FOLDER_ICON_SVG;
        return h("div", {
            class: "card folder-card",
            onclick: () => { location.hash = `#/folders/${f.id}`; },
        }, [
            h("h3", {}, [icon, nameEl]),
            h("p", { text: countsText(f.id) }),
            menuBtn,
            menu,
            picker.element,
        ]);
    }

    function projectCard(p) {
        const { element: nameEl, startEdit } = buildEditableName("span", p.name, async (newName) => {
            await api(`/api/projects/${p.id}`, { method: "PATCH", body: JSON.stringify({ name: newName }) });
            p.name = newName;
        });
        const picker = buildMovePicker({
            folders, projects, blockedFolderIds: new Set(), currentFolderId: projectFolder(p),
            onMove: async (target) => {
                await api(`/api/projects/${p.id}/move`, { method: "POST", body: JSON.stringify({ folder_id: target }) });
                render();
            },
        });
        const [menuBtn, menu] = buildCardMenu(
            async () => {
                try {
                    await api(`/api/projects/${p.id}`, { method: "DELETE" });
                    render();
                } catch (err) {
                    alert(`Could not delete project: ${err.message}`);
                }
            },
            async () => startEdit(),
            () => picker.open(),
        );
        let fuzzingDot = null;
        if (p.is_fuzzing) {
            fuzzingDot = h("span", { class: "fuzzing-dot" });
            attachRunningJobsTooltip(fuzzingDot, p.running_jobs || []);
        }
        return h("div", {
            class: "card",
            onclick: () => { location.hash = `#/projects/${p.id}`; },
        }, [
            h("h3", {}, [fuzzingDot, nameEl]),
            h("p", { text: `${p.target_count || 0} target${p.target_count === 1 ? "" : "s"}` }),
            menuBtn,
            menu,
            picker.element,
        ]);
    }

    function renderGrid() {
        const query = searchInput.value.trim().toLowerCase();
        const here = (name) => !query || name.toLowerCase().includes(query);
        const visibleFolders = folders.filter((f) => folderParent(f) === folderId && here(f.name)).sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
        const visible = projects.filter((p) => projectFolder(p) === folderId && here(p.name));
        // A damaged project has no folder to read: it is listed at the top level.
        const visibleDamaged = folderId ? [] : damagedProjects.filter((d) => here(d.name));
        const anythingHere = folders.some((f) => folderParent(f) === folderId)
            || projects.some((p) => projectFolder(p) === folderId)
            || (!folderId && damagedProjects.length);

        gridBox.innerHTML = "";
        if (!anythingHere) {
            gridBox.appendChild(h("div", { class: "empty", text: folderId ? "This folder is empty." : "No projects yet." }));
            return;
        }
        if (!visibleFolders.length && !visible.length && !visibleDamaged.length) {
            gridBox.appendChild(h("div", { class: "empty", text: "No projects or folders match your search." }));
            return;
        }
        gridBox.appendChild(h("div", { class: "card-grid" }, [
            ...visibleFolders.map(folderCard),
            ...visibleDamaged.map((d) => buildDamagedCard(d, async () => render())),
            ...visible.map(projectCard),
        ]));
    }
    searchInput.addEventListener("input", renderGrid);
    renderGrid();

    app.appendChild(h("section", {}, [
        h("h2", { text: "Projects" }),
        h("div", { class: "toolbar" }, [form, searchInputEl]),
        gridBox,
    ]));

    // Live-update the "currently fuzzing" dots without needing to leave/reenter the page.
    currentStream = new EventSource("/api/stream");
    currentStream.onmessage = () => {};
    for (const name of ["job.queued", "job.started", "job.completed", "job.failed", "job.stopped", "job.paused"]) {
        currentStream.addEventListener(name, async () => {
            try {
                projects = await api("/api/projects");
                if (openMovePopup && !openMovePopup.hidden) return; // do not close the Move dropdown under the user
                renderGrid();
            } catch (e) { /* the next job event retries */ }
        });
    }
}

// ---- Targets ----------------------------------------------------------

// Optional per-project "outputs mirror": a COPY of every target's own .txt
// output is also saved under a directory the pentester picks, one subfolder
// per target (backend/services/output_mirror_service.py). Purely a
// convenience copy outside OptiFuzz's own workspace -- the primary storage
// this app actually relies on is never affected either way.
async function buildOutputsMirrorSection(projectId) {
    const { dir, placeholder } = await api(`/api/projects/${projectId}/outputs-mirror`);

    const dirInput = h("input", {
        class: "outputs-mirror-input",
        placeholder,
        value: dir || "",
    });

    async function save(newDir) {
        try {
            const result = await api(`/api/projects/${projectId}/outputs-mirror`, {
                method: "PUT", body: JSON.stringify({ dir: newDir }),
            });
            clearFieldWarning(dirInput);
            dirInput.value = result.dir || "";
        } catch (err) {
            // Stays red until the folder is corrected, so a wrong path cannot be missed.
            setFieldWarning(dirInput, err.message, { anchor: dirInput.parentElement });
        }
    }
    dirInput.addEventListener("change", () => save(dirInput.value.trim()));

    // Native folder picker -- only available inside the desktop app (the
    // pywebview js_api bridge, backend/run_desktop.py::_Api.pick_folder);
    // a plain browser tab has no such bridge, so fall back to typing the
    // path directly there.
    const pickBtn = h("button", { type: "button", class: "outputs-mirror-folder-btn", title: "Choose folder…" });
    pickBtn.innerHTML = FOLDER_ICON_SVG;
    pickBtn.addEventListener("click", async () => {
        if (!window.pywebview || !window.pywebview.api || !window.pywebview.api.pick_folder) {
            alert("The native folder picker is only available inside the OptiFuzz desktop app -- type the path directly instead.");
            return;
        }
        const picked = await window.pywebview.api.pick_folder(dirInput.value.trim());
        if (picked) await save(picked);
    });

    attachTooltip(
        dirInput,
        "Optional: save a copy of every finished job's .txt output into this folder, one subfolder per target. "
            + "Outputs from jobs you already ran will be copied here too. Leave empty to disable. "
            + "The primary results stored inside OptiFuzz are never affected either way."
    );

    return h("section", { class: "outputs-mirror-section" }, [
        h("h2", { text: "Outputs mirror" }),
        h("div", { class: "outputs-mirror-row" }, [dirInput, pickBtn]),
    ]);
}

async function renderTargets(projectId) {
    const [project, folders] = await Promise.all([api(`/api/projects/${projectId}`), fetchFolders()]);
    setBreadcrumb(folders, project.folder_id, [{ text: project.name }]);

    const gridBox = h("div", {});
    const { element: searchInputEl, input: searchInput } = buildSearchInput({ class: "search-input targets-search", placeholder: "Search targets (name or URL)…" });
    let allTargets = [];
    let damagedTargets = [];

    function renderGrid() {
        const query = searchInput.value.trim().toLowerCase();
        const visible = query
            ? allTargets.filter((t) => t.name.toLowerCase().includes(query) || t.base_url.toLowerCase().includes(query))
            : allTargets;
        const visibleDamaged = query ? damagedTargets.filter((d) => d.name.toLowerCase().includes(query)) : damagedTargets;

        gridBox.innerHTML = "";
        if (!allTargets.length && !damagedTargets.length) {
            gridBox.appendChild(h("div", { class: "empty", text: "No targets yet." }));
            return;
        }
        if (!visible.length && !visibleDamaged.length) {
            gridBox.appendChild(h("div", { class: "empty", text: "No targets match your search." }));
            return;
        }
        const grid = h("div", { class: "card-grid" }, [
            ...visibleDamaged.map((d) => buildDamagedCard(d, refreshTargets)),
            ...visible.map((t) => {
                const { element: nameEl, startEdit } = buildEditableName("span", t.name, async (newName) => {
                    await api(`/api/projects/${projectId}/targets/${t.id}`, {
                        method: "PATCH", body: JSON.stringify({ name: newName }),
                    });
                    t.name = newName;
                });
                const [menuBtn, menu] = buildCardMenu(
                    async () => {
                        try {
                            await api(`/api/projects/${projectId}/targets/${t.id}`, { method: "DELETE" });
                            refreshTargets();
                        } catch (err) {
                            alert(`Could not delete target: ${err.message}`);
                        }
                    },
                    async () => startEdit()
                );
                let fuzzingDot = null;
                if (t.is_fuzzing) {
                    fuzzingDot = h("span", { class: "fuzzing-dot" });
                    attachRunningJobsTooltip(fuzzingDot, t.running_jobs || []);
                }
                return h("div", {
                    class: "card",
                    onclick: () => { location.hash = `#/projects/${projectId}/targets/${t.id}`; },
                }, [
                    h("h3", {}, [fuzzingDot, nameEl]),
                    h("p", { text: t.base_url }),
                    menuBtn,
                    menu,
                ]);
            }),
        ]);
        gridBox.appendChild(grid);
    }
    searchInput.addEventListener("input", renderGrid);

    async function refreshTargets() {
        allTargets = await api(`/api/projects/${projectId}/targets`);
        damagedTargets = (await fetchDamaged(projectId)).filter((d) => d.kind === "target");
        renderGrid();
    }

    // Port field starts EMPTY (just a hint showing what applies by default)
    // -- but a port is always spliced into the submitted base_url, whether
    // the pentester typed one or not: an explicit value if given, otherwise
    // the scheme's own real technical default (443 for https, 80 for http).
    // (Used to default http to 8080 -- explicitly changed back to the real
    // default, 80: it also fixes a latent bug this had, see the port-suffix
    // comment below.)
    function inferDefaultPort(url) {
        return url.trim().toLowerCase().startsWith("https://") ? "443" : "80";
    }
    const nameInput = h("input", { class: "target-name-input", placeholder: "Target name (e.g. api.example.com)", maxlength: String(MAX_NAME_LENGTH) });
    const urlInput = h("input", { class: "target-url-input", placeholder: "Base URL (e.g. https://api.example.com/)", maxlength: "2000" });
    const portInput = h("input", {
        type: "number", min: "1", max: "65535", class: "port-input", placeholder: "Default",
    });
    attachTooltip(
        portInput,
        "Port for this target. Leave empty to use the default for the scheme: 443 for https, 80 for http."
    );

    const form = h("form", { class: "inline-form", novalidate: "novalidate", onsubmit: async (e) => {
        e.preventDefault();
        const name = nameInput.value.trim();
        let baseUrl = urlInput.value.trim();
        if (!name) { setFieldWarning(nameInput, "Enter a name for the target."); return; }
        if (!baseUrl) { setFieldWarning(urlInput, "Enter the target's base URL."); return; }
        try {
            const parsed = new URL(baseUrl);
            // The Port field wins; empty, the port typed in the URL itself ("http://host:8916/") is kept, and only
            // without either the scheme's default applies. Real, reported bug (BUG-033): the port typed in the URL
            // was dropped, the URL being rebuilt from the host name alone, so the target pointed somewhere else.
            const effectivePort = portInput.value.trim() || parsed.port || inferDefaultPort(baseUrl);
            // Rebuilding the URL from its parts explicitly, not
            // `parsed.port = effectivePort; baseUrl = parsed.href` -- the
            // URL API silently OMITS a port that matches its scheme's own
            // *technical* default (443 for https, 80 for http), which broke
            // splicing :443 onto an https URL. Doing it by hand also lets
            // this app apply its OWN default (443/80, the same real values)
            // the same way on purpose: when the effective port already
            // matches that default, leave it out entirely -- https/http
            // already imply it, no ":443"/":80" needed -- and only spell
            // out the port when it's actually something else.
            const isDefaultPort = effectivePort === inferDefaultPort(parsed.href);
            const portSuffix = isDefaultPort ? "" : `:${effectivePort}`;
            baseUrl = `${parsed.protocol}//${parsed.hostname}${portSuffix}${parsed.pathname}${parsed.search}${parsed.hash}`;
        } catch (err) { /* malformed URL -- let the backend's own validation reject it */ }
        try {
            await api(`/api/projects/${projectId}/targets`, {
                method: "POST",
                body: JSON.stringify({ name, base_url: baseUrl }),
            });
        } catch (err) {
            // The server says which part is wrong; the warning goes next to that field.
            const text = err.message.toLowerCase();
            const field = text.includes("port") ? portInput : text.includes("url") ? urlInput : nameInput;
            setFieldWarning(field, err.message);
            return;
        }
        await refreshTargets();
        form.reset();
    } }, [
        nameInput,
        urlInput,
        h("label", { class: "port-label", text: "Port" }),
        portInput,
        h("button", { class: "primary", type: "submit", text: "+ New Target" }),
    ]);

    app.appendChild(await buildOutputsMirrorSection(projectId));

    // Downloads every target's own export in this project -- explicit
    // request, 2026-09-24. No hide-rules forwarding here (2026-10-01):
    // Results hide rules are now a per-TARGET concept (see
    // resultsHideFilters' own comment in renderWorkspace for the bug that
    // fixed), so there's no longer a single rule set that could correctly
    // apply to every target at once -- each target's own export shows
    // everything, unfiltered, rather than silently applying some ONE
    // target's rules to all the others.
    // Two formats, picked from the small arrow beside the main button
    // (explicit request): a .zip with one separate self-contained HTML per
    // target, or a single combined HTML reproducing this own Targets page
    // (search + cards, minus anything that mutates data -- no "+ New
    // Target" form, no Outputs mirror section, no export buttons) that, in
    // turn, opens any target's own JOBS/RESULTS/TREE workspace in place,
    // exactly like clicking a card does here live -- see
    // export_service.export_project_html. Picking a format in the menu only
    // changes the main button (its label and what a click downloads); nothing
    // is downloaded until the button itself is clicked (explicit request,
    // 2026-10-17). The picked format -- not necessarily .zip -- is remembered globally
    // (backend ui-prefs, not localStorage -- see loadPref's own comment),
    // across every project and across an app restart, explicit request.
    const EXPORT_ALL_FORMATS = {
        zip: { label: "Export all targets: separate reports (.zip)", title: "Download a .zip with a self-contained HTML report of every target in this project.", path: "export-all" },
        html: { label: "Export all targets: combined report (.html)", title: "Download one combined, self-contained HTML page with every target in this project.", path: "export-all-combined" },
    };
    const exportAllMainBtn = h("button", { type: "button", class: "export-target-btn export-all-main-btn" });
    function currentExportAllFormat() {
        const saved = loadPref("export-all-format", "zip");
        return EXPORT_ALL_FORMATS[saved] ? saved : "zip";
    }
    function downloadExportAll(format) {
        downloadFromServer(`/api/projects/${projectId}/${EXPORT_ALL_FORMATS[format].path}`);
    }
    function setExportAllFormat(format) {
        savePref("export-all-format", format);
        exportAllMainBtn.textContent = EXPORT_ALL_FORMATS[format].label;
        exportAllMainBtn.title = EXPORT_ALL_FORMATS[format].title;
        Array.prototype.forEach.call(exportAllMenu.querySelectorAll(".filter-chip"), (btn) => {
            btn.classList.toggle("active", btn.dataset.format === format);
        });
    }
    exportAllMainBtn.addEventListener("click", () => downloadExportAll(currentExportAllFormat()));
    const exportAllArrowBtn = h("button", {
        type: "button", class: "export-target-btn export-all-arrow-btn", text: "▾",
        title: "Choose a download format",
    });
    const exportAllMenu = h("div", { class: "filters-popup export-all-menu", hidden: "hidden" }, [
        h("button", {
            type: "button", class: "filter-chip", text: "Separate reports (.zip)", "data-format": "zip",
            onclick: () => {
                exportAllMenu.hidden = true;
                setExportAllFormat("zip");
            },
        }),
        h("button", {
            type: "button", class: "filter-chip", text: "Combined report (single .html)", "data-format": "html",
            onclick: () => {
                exportAllMenu.hidden = true;
                setExportAllFormat("html");
            },
        }),
    ]);
    setExportAllFormat(currentExportAllFormat()); // sets the main button's label/title AND the right menu item's .active state
    exportAllArrowBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        exportAllMenu.hidden = !exportAllMenu.hidden;
    });
    // Same self-removing "closes on an outside click" pattern as
    // buildCardMenu's own onDocumentClick -- unregisters itself the first
    // time it fires after this button has left the DOM (navigated away
    // from this Targets page) instead of leaking a listener forever.
    function onDocumentClickCloseExportAllMenu(e) {
        if (!document.body.contains(exportAllArrowBtn)) {
            document.removeEventListener("click", onDocumentClickCloseExportAllMenu);
            return;
        }
        if (e.target !== exportAllArrowBtn && !exportAllMenu.contains(e.target)) exportAllMenu.hidden = true;
    }
    document.addEventListener("click", onDocumentClickCloseExportAllMenu);
    const exportAllGroup = h("div", { class: "export-all-group filters-dropdown" }, [
        exportAllMainBtn, exportAllArrowBtn, exportAllMenu,
    ]);

    app.appendChild(h("section", {}, [
        h("div", { class: "section-header-row" }, [h("h2", { text: "Targets" }), exportAllGroup]),
        h("div", { class: "toolbar" }, [form, searchInputEl]),
        gridBox,
    ]));

    await refreshTargets();

    // Live-update the "currently fuzzing" dot without needing to leave/reenter the page.
    currentStream = new EventSource("/api/stream");
    currentStream.onmessage = () => {};
    for (const name of ["job.queued", "job.started", "job.completed", "job.failed", "job.stopped", "job.paused"]) {
        currentStream.addEventListener(name, (evt) => {
            const data = JSON.parse(evt.data);
            if (data.job && data.job.project_id === projectId) refreshTargets();
        });
    }
}

// ---- Inline "Fuzz this path" launcher (shared by Results and TREE) ------
//
// "Fuzz this path" from a Results row or a TREE node no longer navigates
// anywhere -- it opens a full New Fuzz form (the exact same form JOBS uses)
// directly under that row, pre-filled and ready to launch, without moving
// tabs or disturbing scroll position. Launching it closes the section again
// and refreshes JOBS's background job list so Running/Jobs is current
// whenever the pentester does visit that tab.
//
// The built form is cached by path (not rebuilt on every re-render) so a
// live SSE-triggered Results rebuild while the pentester is mid-typing
// doesn't throw their in-progress input away -- the same DOM node just gets
// re-appended into the freshly-rebuilt row (it may lose focus, but not the
// typed values).
function createInlineFuzzLauncherManager(projectId, targetId, onOpenChange, onLaunched) {
    const open = new Set();
    const cache = new Map(); // path -> "pending" | {element, setPath}

    function isOpen(path) {
        return open.has(path);
    }
    function get(path) {
        return cache.get(path);
    }
    function toggle(path) {
        if (open.has(path)) {
            open.delete(path);
            cache.delete(path);
            onOpenChange();
            return;
        }
        open.add(path);
        cache.set(path, "pending");
        buildNewFuzzForm(projectId, targetId, async () => {
            open.delete(path);
            cache.delete(path);
            await onLaunched();
            onOpenChange();
        }).then(({ element, setPath }) => {
            if (!open.has(path)) return; // closed again before the form finished loading
            setPath(path);
            cache.set(path, { element, setPath });
            onOpenChange();
        });
        onOpenChange();
    }

    return { isOpen, get, toggle };
}

function buildInlineFuzzLauncherBody(entry) {
    const body = h("div", { class: "inline-fuzz-launcher" });
    if (entry && entry !== "pending") {
        body.appendChild(entry.element);
    } else {
        body.appendChild(h("div", { class: "hint", text: "Loading…" }));
    }
    return body;
}

// Results-table variant: the launcher lives in its own full-width row
// directly under the result it was opened from.
function buildInlineFuzzLauncherRow(colCount, entry) {
    return h("tr", { class: "inline-fuzz-row" }, [
        h("td", { colspan: String(colCount) }, [buildInlineFuzzLauncherBody(entry)]),
    ]);
}

// ---- Target workspace ---------------------------------------------------

const ACTIVE_JOB_STATUSES = new Set(["QUEUED", "RUNNING", "PAUSED"]);

async function renderWorkspace(projectId, targetId, tab) {
    const [project, target, folders] = await Promise.all([
        api(`/api/projects/${projectId}`),
        api(`/api/projects/${projectId}/targets/${targetId}`),
        fetchFolders(),
    ]);
    const TAB_LABELS = { jobs: "JOBS", results: "RESULTS", tree: "TREE" };
    setBreadcrumb(folders, project.folder_id, [
        { text: project.name, href: `#/projects/${projectId}` },
        { text: target.name },
        { text: TAB_LABELS[tab] },
    ]);

    const workspaceBase = `#/projects/${projectId}/targets/${targetId}`;
    // A single self-contained HTML snapshot of this Target,
    // openable later with no backend running. A plain navigation (not
    // api(), which always expects JSON) -- the endpoint's own
    // Content-Disposition: attachment header makes even the desktop app's
    // WebView2 view (a real Chromium browser control) trigger its native
    // Save As dialog on its own, no custom pywebview bridge needed.
    const exportBtn = h("button", {
        type: "button", class: "export-target-btn", text: "Export target (HTML)",
        title: "Download a self-contained HTML snapshot of this target (Tree, Results, Jobs) -- works offline, no backend needed.",
    });
    exportBtn.addEventListener("click", () => {
        // Whatever Results hide rules are active right now (resultsHideFilters,
        // declared further down in this same function -- safe to reference
        // here since this callback only ever runs on a later click, well
        // after the whole function body -- and that const -- has already run)
        // travel to the backend as a query param, so the export opens with
        // the same rows already hidden instead of resetting to everything
        // visible (explicit request, 2026-09-24) -- see export_target's own
        // docstring in backend/api/targets.py for the full rationale.
        const hideRulesParam = resultsHideFilters.length
            ? `?hide_rules=${encodeURIComponent(JSON.stringify(resultsHideFilters))}`
            : "";
        downloadFromServer(`/api/projects/${projectId}/targets/${targetId}/export${hideRulesParam}`);
    });
    // TREE only: the absolute URL of every tree path as a .txt, to hand to other tools (scanners, crawlers).
    const treeUrlsBtn = h("button", {
        type: "button", class: "export-target-btn tree-urls-btn", text: "Export URLs (TXT)",
        title: "Download a .txt with the absolute URL of every path in the tree, one per line.",
    });
    treeUrlsBtn.addEventListener("click", () => {
        downloadFromServer(`/api/projects/${projectId}/targets/${targetId}/tree-urls`);
    });
    const tabs = h("div", { class: "workspace-tabs" }, [
        h("a", { class: `workspace-tab${tab === "jobs" ? " active" : ""}`, href: workspaceBase, text: "JOBS" }),
        h("a", { class: `workspace-tab${tab === "results" ? " active" : ""}`, href: `${workspaceBase}/results`, text: "RESULTS" }),
        h("a", { class: `workspace-tab${tab === "tree" ? " active" : ""}`, href: `${workspaceBase}/tree`, text: "TREE" }),
        ...(tab === "tree" ? [treeUrlsBtn] : []),
        exportBtn,
    ]);
    app.appendChild(tabs);
    // A job or the tree whose file cannot be read is not shown; say so, and offer the repair.
    const damagedBanner = buildDamagedBanner(
        (await fetchDamaged(projectId, targetId)).filter((d) => d.kind === "job" || d.kind === "tree"),
        async () => render(),
    );
    if (damagedBanner) app.appendChild(damagedBanner);
    // Results/TREE's own toolbar row (search + filters + add-path) sticks
    // right below the workspace tabs while scrolling too (explicit
    // request) -- its sticky `top` needs to land exactly at the tabs bar's
    // own stuck height (`tabs.offsetHeight`, measured rather than guessed --
    // see .workspace-tabs's own docstring for why a guessed number drifts
    // out of sync). Deliberately NOT including the tabs bar's own
    // margin-bottom here: that margin is the gap between the two, and
    // .results-toolbar-sticky/.tree-toolbar-sticky's own `margin-top: -16px;
    // padding-top: 16px` (styles.css) pulls it inside the toolbar's OWN
    // sticky box instead (the exact same trick .workspace-tabs itself uses
    // against #app's padding) -- real bug this fixes: with the gap living
    // only in the tabs bar's margin (unpainted, no element's background
    // covers it), once BOTH rows were stuck the margin became a persistent
    // see-through band showing whatever scrolled behind it, instead of
    // solid background.
    //
    // Linux only (html.linux, set in index.html): measure the EXACT, fractional
    // height and keep it in sync. offsetHeight rounds to a whole pixel, but
    // here the bar is fractional (line-height 4/3 em), so a rounded `top` left
    // a sub-pixel seam between the two sticky bars. Chromium (Windows) snaps
    // everything to whole pixels when painting and never shows it; WebKitGTK
    // paints at fractional positions, so scrolled rows flashed through the
    // seam. The observer also re-measures once the bundled fonts finish
    // loading (they load asynchronously there, unlike Windows' system fonts)
    // and the bar's height changes. Windows keeps the original measurement.
    const onLinux = document.documentElement.classList.contains("linux");
    const applyTabsHeight = () => {
        // Each page render builds its own tabs bar and observer. After navigating away, the old bar is
        // detached and measures 0; without this guard its observer fires and overwrites the live
        // page's value with 0px (the toolbar then sticks UNDER the tabs and seems to vanish).
        if (!tabs.isConnected) return;
        const height = onLinux ? tabs.getBoundingClientRect().height : tabs.offsetHeight;
        if (!(height > 0)) return;
        document.documentElement.style.setProperty("--tabs-sticky-height", `${height}px`);
    };
    applyTabsHeight();
    if (onLinux && window.ResizeObserver) new ResizeObserver(applyTabsHeight).observe(tabs);

    const jobsSection = h("div", {});
    const resultsBody = h("tbody", {});
    // Results is virtualized: the full, ordered list of rows is planned as
    // cheap builder functions, and only the slice around the viewport is
    // actually built into the DOM (see paintResultsWindow). Building every
    // row up front cost seconds per tab switch on large result sets.
    let resultsPlan = [];
    // Parallel to resultsPlan -- each entry's own grouping key, in the same
    // order, so revealResultsPath() can find a path's row index without
    // building any DOM for it.
    let resultsPlanKeys = [];
    // Same order again -- each entry's own RAW path ("/api" vs "/api/"). Two
    // different results can share one key (the 301 stub "/api" and the real
    // directory "/api/"), so revealResultsPath() needs the raw path to pick
    // the exact row that was fuzzed.
    let resultsPlanPaths = [];
    // Same order as resultsPlan/resultsPlanKeys -- each entry's own
    // `seen_key` (results_service.annotate_new), or undefined for a
    // synthetic placeholder (nothing real to mark seen). Accumulated into
    // visitedSeenKeys below, NOT reset per render -- it has to survive the
    // whole visit, since collapsing/expanding/searching rebuilds the plan
    // repeatedly within one visit.
    let resultsPlanSeenKeys = [];
    // Every real result's seen_key that was actually painted into the DOM at
    // some point during THIS visit -- explicit request: a result scrolled
    // past, or left hidden behind a collapsed parent, must stay NEW even
    // after leaving the tab; only what was genuinely on screen gets marked.
    const visitedSeenKeys = new Set();
    let lastResultsHierarchy = null; // set by renderResultsTree(), read by revealResultsPath()
    let resultsRowHeight = 30; // average px per plan entry, refined as rows paint -- only a fallback
    // Measured height of every plan entry that has ever painted. Rows are NOT
    // all the same height: a long redirect URL wraps onto several lines
    // (overflow-wrap: anywhere), so one average mis-places everything computed
    // from it (spacers, scroll targets). Keyed by entryId(), so it survives the
    // plan being rebuilt; cleared when the window is resized (wrapping changes).
    const entryHeights = new Map();
    const RESULTS_OVERSCAN = 20;
    const knownJobIds = new Set();
    let hasActiveJobs = false;
    let allJobs = []; // full job list incl. config -- backs the Results "already fuzzed" popover
    let openHistoryPath = null; // Results row whose fuzz-history panel is open, if any
    let openJobInfoId = null; // JOBS row (by job id) whose own fuzz-options panel is open, if any
    let treeNodesByPath = new Map(); // exact path -> TREE node -- backs the "in TREE" add/remove icon

    // Same shape buildFuzzHistoryPanel() already expects (tree_service.fuzz_history's
    // per-entry dict) -- reused here for a single job's own row rather than
    // a path's whole history, so the JOBS "i" button can show the exact
    // same table the "Fuzzed" tag does elsewhere, just for one job.
    function jobToHistoryEntry(job) {
        return {
            job_id: job.id,
            path: job.path,
            fuzz_keyword: job.fuzz_keyword || "",
            status: job.status,
            wordlist_sources: job.wordlist_sources || [],
            extensions: (job.config && job.config.extensions) || [],
            config: job.config || {},
            result_count: job.result_count,
            output_stem: job.output_stem,
            raw_filename: job.raw_filename,
            pause_on_status: job.pause_on_status || [],
            // Only actually rendered for JOBS' own single-job panel
            // (buildFuzzHistoryPanel's hideStatus branch) -- Date moved
            // there from the main table's own row (2026-09-24), replaced
            // there by the live Rate/Errors columns.
            date: job.started_at || job.created_at,
        };
    }

    // ---- Elapsed-time tracking (JOBS table's "Elapsed" column) --------
    // Ticks live (setInterval below) while a job is QUEUED/RUNNING, freezes
    // at the final duration once terminal, and freezes-then-resumes across
    // a PAUSED span. There's no backend field for "total time spent
    // paused" (pause/resume isn't a full feature yet) -- accumulated here,
    // client-side, per job id, for this render session only; resets on a
    // page reload, same as every other per-session UI state in this file.
    const jobTimerState = new Map(); // job_id -> { pausedAccumMs, pauseStartedAt, lastStatus }
    // The last live job.progress of each RUNNING job. A REST job only carries the last checkpoint
    // (completed_requests moves at a pause or every 15 s), so rebuilding the table (opening a job's
    // details, any lifecycle event) used to put "(x/y)" back to that older number until the next tick:
    // real, reported bug, the counter went back while the details were open.
    const liveJobProgress = new Map(); // job_id -> job.progress payload
    let refreshJobsSeq = 0; // see refreshJobs

    function updateJobTimerState(job) {
        let state = jobTimerState.get(job.id);
        if (!state) {
            state = { pausedAccumMs: 0, pauseStartedAt: null, lastStatus: null };
            jobTimerState.set(job.id, state);
        }
        if (job.status === "PAUSED" && state.lastStatus !== "PAUSED") {
            state.pauseStartedAt = Date.now();
        } else if (job.status !== "PAUSED" && state.lastStatus === "PAUSED" && state.pauseStartedAt) {
            state.pausedAccumMs += Date.now() - state.pauseStartedAt;
            state.pauseStartedAt = null;
        }
        state.lastStatus = job.status;
    }

    function computeElapsedMs(job) {
        if (!job.started_at) return null;
        // The backend sums the time the job really ran (active_seconds, plus the current segment while
        // RUNNING): pauses, failures and the time a job sat waiting never count, whatever this page saw.
        if (job.active_seconds !== null && job.active_seconds !== undefined) {
            const running = job.status === "RUNNING" && job.running_since
                ? Math.max(0, Date.now() - new Date(job.running_since).getTime())
                : 0;
            return job.active_seconds * 1000 + running;
        }
        // Jobs saved before active_seconds existed: wall clock minus the pauses this page saw.
        const state = jobTimerState.get(job.id) || { pausedAccumMs: 0, pauseStartedAt: null };
        const startedMs = new Date(job.started_at).getTime();
        if (job.status === "PAUSED") {
            const frozenAt = state.pauseStartedAt || Date.now();
            return Math.max(0, frozenAt - startedMs - state.pausedAccumMs);
        }
        if (ACTIVE_JOB_STATUSES.has(job.status)) {
            return Math.max(0, Date.now() - startedMs - state.pausedAccumMs);
        }
        const endedMs = job.ended_at ? new Date(job.ended_at).getTime() : Date.now();
        return Math.max(0, endedMs - startedMs - state.pausedAccumMs);
    }

    // JOBS' own Rate/Errors columns (2026-09-24, replacing Date's old slot --
    // Date itself moved into the fuzz-options detail panel, see
    // buildFuzzHistoryPanel's own hideStatus branch). Live values while
    // RUNNING come from the job.progress SSE handler below, which overwrites
    // these cells' text directly -- this is only the REST-fetched fallback
    // (initial render, or after a lifecycle event rebuilds the whole table),
    // where there's no live dirsearch output to read a current rate from,
    // only what's already persisted on the job itself. A RUNNING job has no
    // persisted "current rate" (only completed_requests/completed_lines are,
    // and those only advance at a checkpoint, not live) -- "—" until the
    // first real SSE tick arrives is honest; anything else (QUEUED, PAUSED,
    // terminal) has no more live ticks coming, so the average over its own
    // elapsed time so far is the real, right-forever number to show.
    function formatRateCellText(job) {
        if (job.status === "RUNNING") return "—";
        const elapsedMs = computeElapsedMs(job);
        if (!elapsedMs || !job.completed_requests) return "—";
        const avg = job.completed_requests / (elapsedMs / 1000);
        return `Avg. Rate: ${avg.toFixed(1)}/s`;
    }
    function formatErrorsCellText(job) {
        return String(job.errors || 0);
    }

    async function loadTreeNodes(skipRender = false) {
        try {
            const nodes = await api(`/api/projects/${projectId}/targets/${targetId}/tree`);
            treeNodesByPath = new Map(nodes.filter((n) => !n.synthetic).map((n) => [n.path, n]));
        } catch (e) { /* best-effort -- Results still works, just without the "in TREE" indicator */ }
        if (!skipRender) renderResultsTree();
    }

    // Pre-indexed once per refreshJobs() (not scanned per row) -- Results
    // used to re-filter the ENTIRE job list for every single row (both for
    // the "Fuzzed" tag and the "Fuzzed only" filter), an O(results × jobs)
    // cost paid on every render that got noticeably slow with many results
    // and many jobs on the same target. O(1) per row now.
    // "/es-eu" and "/es-eu/" are two rows but one place: the fuzz is shown on the
    // place's primary row only (pickPrimaryItem -- the one the children hang from).
    // A place with children but no row of its own is shown as a synthetic row at the
    // slash-less key, which is then the one tagged.
    let jobsByPathKey = new Map(); // normalizeKey(job path) -> [job, ...], newest first
    let primaryPathByKey = new Map();
    let primaryPathByKeySize = -1;
    function fuzzHistoryForPath(path) {
        if (primaryPathByKeySize !== allResults.length) {
            const byKey = new Map();
            for (const r of allResults) {
                const key = normalizeKey(r.path);
                if (!byKey.has(key)) byKey.set(key, []);
                byKey.get(key).push(r);
            }
            primaryPathByKey = new Map([...byKey].map(([key, items]) => [key, pickPrimaryItem(items).path]));
            primaryPathByKeySize = allResults.length;
        }
        const key = normalizeKey(path);
        if (primaryPathByKey.has(key) && primaryPathByKey.get(key) !== path) return [];
        return jobsByPathKey.get(key) || [];
    }

    async function refreshJobs() {
        // Lifecycle events come in bursts (Resume = job.queued then job.started a moment later), each starting
        // its own fetch, and the answers can arrive out of order: the older one (QUEUED) used to win and the row
        // stayed stale until the next event -- Elapsed frozen at the paused time while the job ran (found by the
        // regression e2e). Only the answer to the latest call is drawn.
        const seq = ++refreshJobsSeq;
        const jobs = await api(`/api/projects/${projectId}/targets/${targetId}/jobs`);
        if (seq !== refreshJobsSeq) return;
        allJobs = jobs;
        jobsByPathKey = new Map();
        for (const j of jobs) {
            const key = normalizeKey(jobFuzzedPath(j));
            if (!jobsByPathKey.has(key)) jobsByPathKey.set(key, []);
            jobsByPathKey.get(key).push(j);
        }
        for (const list of jobsByPathKey.values()) {
            list.sort((a, b) => (a.created_at < b.created_at ? 1 : -1)); // newest first, matching tree_service.fuzz_history
        }
        jobs.forEach((j) => { knownJobIds.add(j.id); updateJobTimerState(j); });
        hasActiveJobs = jobs.some((j) => ACTIVE_JOB_STATUSES.has(j.status));
        jobsSection.innerHTML = "";
        if (!jobs.length) {
            jobsSection.appendChild(h("div", { class: "empty", text: "No fuzz jobs yet." }));
            return;
        }
        const table = h("table", { class: "jobs-table" }, [
            h("thead", {}, [h("tr", {}, [
                h("th", { text: "Status" }), h("th", { text: "" }), h("th", { text: "" }), h("th", { text: "Path" }),
                h("th", { text: "Progress" }), h("th", { text: "Results", class: "jobs-col-center" }),
                h("th", { text: "Rate" }), h("th", { text: "Errors", class: "jobs-col-center" }), h("th", { text: "Elapsed" }),
                h("th", { text: "" }),
            ])]),
        ]);
        const tbody = h("tbody", {});
        // Newest first, always by creation time (the order the server lists them in is not a promise).
        const newestFirst = jobs.slice().sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0));
        for (const job of newestFirst) {
            // Its OWN column (between Status and the Resume/Pause/Stop
            // buttons), not sharing a cell with them -- explicit request:
            // sharing the actions cell meant that once Resume ("▶ Resume",
            // the widest label) also had to fit alongside it, the cell
            // wasn't wide enough and wrapped (icon on its own line, label
            // below it) instead of staying on one row.
            const infoOpen = openJobInfoId === job.id;
            const infoBtn = h("button", {
                type: "button",
                class: `icon-btn job-info-btn${infoOpen ? " job-info-btn-active" : ""}`,
                title: "Fuzz options this job ran with",
                onclick: () => {
                    openJobInfoId = infoOpen ? null : job.id;
                    refreshJobs();
                },
            });
            infoBtn.innerHTML = INFO_ICON_SVG;

            const actions = h("div", { style: "display:flex;gap:4px;align-items:center;" });
            if (job.status === "PAUSED" || job.status === "FAILED") {
                // Only an auto-pause that caught its trigger request can skip that word.
                const canSkipWord = job.skip_completed_lines !== null && job.skip_completed_lines !== undefined;
                const repeatWord = !canSkipWord || resumeRepeatsWord(job.id);
                const resumeBtn = h("button", {
                    class: "primary resume-main-btn",
                    text: "▶ Resume",
                    title: repeatWord ? "Resume" : "Resume, skipping the word that paused it",
                    onclick: async () => {
                        await api(`/api/jobs/${job.id}/resume?repeat_word=${repeatWord}`, { method: "POST" });
                        refreshJobs();
                    },
                });
                if (!canSkipWord) {
                    actions.appendChild(resumeBtn);
                } else {
                    const gearBtn = h("button", {
                        type: "button",
                        class: `primary resume-gear-btn${repeatWord ? "" : " resume-gear-skip"}`,
                        title: repeatWord ? "Resume options" : "Resume options: the word that paused it will be skipped",
                        onclick: () => {
                            openResumeMenuId = openResumeMenuId === job.id ? null : job.id;
                            refreshJobs();
                        },
                    });
                    gearBtn.innerHTML = GEAR_ICON_SVG;
                    const group = h("div", { class: "resume-gear-wrap" }, [resumeBtn, gearBtn]);
                    if (openResumeMenuId === job.id) {
                        const check = h("input", { type: "checkbox" });
                        check.checked = repeatWord;
                        check.addEventListener("change", () => {
                            setResumeRepeatsWord(job.id, check.checked);
                            refreshJobs();
                        });
                        group.appendChild(h("label", { class: "resume-gear-menu" }, [
                            check, h("span", { text: "Repeat the word that paused it" }),
                        ]));
                    }
                    actions.appendChild(group);
                }
            } else if (job.status === "QUEUED" || job.status === "RUNNING") {
                actions.appendChild(h("button", {
                    text: "⏸ Pause",
                    onclick: async () => { await api(`/api/jobs/${job.id}/pause`, { method: "POST" }); refreshJobs(); },
                }));
            }
            // Stop only exists while there is something to stop (queued, running
            // or paused) -- a finished job (completed/failed/stopped) shows no
            // Stop button at all, not a disabled one.
            if (ACTIVE_JOB_STATUSES.has(job.status)) {
                actions.appendChild(h("button", {
                    text: "Stop",
                    onclick: async () => { await api(`/api/jobs/${job.id}/stop`, { method: "POST" }); refreshJobs(); },
                }));
            }

            // A plain "🗑" emoji ignores `color` (emoji glyphs are
            // pre-colored) -- an inline SVG using currentColor is the only
            // reliable way to make this button actually render red.
            const deleteBtn = h("button", {
                class: "job-delete-btn",
                title: "Delete this job, its results, and its saved output file",
                onclick: async () => {
                    if (!confirm("Delete this job, its results, and its saved output file? This cannot be undone.")) {
                        return;
                    }
                    await api(`/api/jobs/${job.id}`, { method: "DELETE" });
                    allResults = allResults.filter((r) => r.job_id !== job.id);
                    renderResultsTree();
                    refreshJobs();
                },
            });
            deleteBtn.innerHTML = TRASH_ICON_SVG;
            if (ACTIVE_JOB_STATUSES.has(job.status)) deleteBtn.setAttribute("disabled", "disabled");

            const statusCell = h("td", {}, [h("span", { class: `job-status job-${job.status}`, text: job.status })]);
            if (job.status === "PAUSED" && job.auto_paused) {
                // pause_on_status is only ever non-empty when the
                // status-detection trigger is even armed (JobManager only
                // sets auto_paused from a crash-restart reconciliation or
                // from that trigger firing -- an empty list here can only
                // mean the former, since the trigger itself requires a
                // non-empty list to ever fire at all).
                const title = job.auto_pause_status
                    ? `Auto-paused: status ${job.auto_pause_status} detected`
                    : job.pause_on_status.length
                    ? `Auto-paused: status ${job.pause_on_status.join(", ")} detected`
                    : "Auto-paused: the app was closed or crashed while this job was running";
                statusCell.appendChild(h("span", { class: "hint", title, text: " ⚠ auto" }));
            }
            if (job.status === "PAUSED" && !job.auto_paused && job.error_reason) {
                // dirsearch gave up on its own and exited normally (e.g. too many request
                // errors in a row): the job is paused at its real position, not completed.
                statusCell.appendChild(h("span", { class: "hint", title: "dirsearch stopped early", text: " ⚠ stopped early" }));
                statusCell.appendChild(h("button", {
                    type: "button",
                    class: "icon-btn job-error-info",
                    title: "Why did it stop?",
                    text: "ⓘ",
                    onclick: () => showModal("Job stopped early", job.error_reason),
                }));
            }
            if (job.status === "FAILED" && job.error_reason) {
                statusCell.appendChild(h("button", {
                    type: "button",
                    class: "icon-btn job-error-info",
                    title: "Why did this fail?",
                    text: "ⓘ",
                    onclick: () => showModal("Job failed", job.error_reason),
                }));
            }

            tbody.appendChild(h("tr", { "data-job-row": job.id }, [
                statusCell,
                h("td", { class: "job-info-cell" }, [infoBtn]),
                h("td", {}, [actions]),
                h("td", {}, [job.fuzz_keyword
                    ? buildFuzzJobPath(job)
                    : buildClickablePath(job.path, target.base_url, pathWithoutQuery(job.path))]),
                (() => {
                    const cell = h("td", { class: "jobs-progress-cell" });
                    const live = job.status === "RUNNING" ? liveJobProgress.get(job.id) : null;
                    renderProgressCell(cell, live
                        ? { pct: `${live.overall_percent}%`, detail: ` (${live.overall_done}/${live.overall_total})` }
                        : formatProgress(job));
                    return cell;
                })(),
                h("td", { class: "jobs-col-center" }, [
                    // JOBS' own Fuzzed-history panel never shows its own Results
                    // column (too narrow, overflowed) -- this outer count is the
                    // clickable one here instead (explicit request).
                    job.result_count
                        ? h("button", {
                            type: "button", class: "results-count-link", text: String(job.result_count),
                            title: "Go to Results",
                            onclick: () => goToResultsAndReveal(projectId, targetId, jobFuzzedPath(job)),
                        })
                        : h("span", { text: "0" }),
                ]),
                h("td", {
                    class: "jobs-rate-cell", "data-rate-cell": job.id,
                    text: job.status === "RUNNING" && liveJobProgress.has(job.id)
                        ? `${liveJobProgress.get(job.id).rate}/s`
                        : formatRateCellText(job),
                }),
                h("td", { class: "jobs-errors-cell", "data-errors-cell": job.id, text: formatErrorsCellText(job) }),
                h("td", { class: "jobs-elapsed-cell", "data-elapsed-cell": job.id, text: formatElapsed(computeElapsedMs(job)) }),
                h("td", { class: "job-delete-cell" }, [deleteBtn]),
            ]));
            if (infoOpen) {
                tbody.appendChild(h("tr", { class: "fuzz-history-row" }, [
                    h("td", { colspan: "10" }, [
                        h("div", { class: "fuzz-history-panel" }, [buildFuzzHistoryPanel([jobToHistoryEntry(job)], true)]),
                    ]),
                ]));
            }
        }
        table.appendChild(tbody);
        jobsSection.appendChild(table);
    }

    // Results tree: a result whose path is an ancestor of another result's
    // path (e.g. "/admin/" found, then "/admin/index.html" found) groups
    // the second under the first, collapsible -- including a synthetic
    // placeholder row for an ancestor that was never itself discovered
    // (buildPathHierarchy()). A display convenience over the flat
    // auto-discovered Results list, not the manually-curated FUZZ TREE from
    // the spec (a separate feature).
    //
    // dirsearch reports a redirecting directory as the bare path (e.g.
    // "/api" with redirect "/api/", not "/api/" itself -- verified against a
    // real run), so grouping keys are normalized (trailing slash stripped)
    // rather than compared as raw strings, or "/api" would never match as
    // the parent of "/api/v1".
    let allResults = [];
    // Kept alongside allResults (not rebuilt from it on every addResults()
    // call) -- doing `new Set(allResults.map(...))` on every incoming batch
    // was an O(existing results) cost paid on every single live update,
    // several times a second per the job.result SSE handler's own comment,
    // which got noticeably slow once a target had thousands of results.
    // Keyed by the full exact-duplicate tuple (see addResults' own comment),
    // not just path.
    const seenResultKeys = new Set();
    const collapsedRouteKey = `results/${projectId}/${targetId}`; // keyed by normalized path
    const collapsedParents = getCollapsedSet(collapsedRouteKey);
    const newlyArrivedPaths = new Set(); // keyed by raw result.path

    // ---- Results filters: a free-text search, a "fuzzed only" toggle, and
    // any number of composable "hide" rules (status/size/parent path) -- a
    // result is hidden if it fully matches at least one active rule. ----
    // Persisted per target via the backend (same ui-prefs store hide rules
    // use) -- explicit request: search/Fuzzed-only/status must both stay
    // independent per target AND survive a restart, not just a tab switch.
    // A brand-new target has never saved anything under its own key, so it
    // always starts from these defaults, never another target's values.
    const resultsViewKey = `results/${projectId}/${targetId}`;
    const resultsViewMemo = loadPref(resultsViewKey, { search: "", fuzzedOnly: false, statuses: "" });
    let resultsSearchQuery = resultsViewMemo.search;
    let showFuzzedResultsOnly = resultsViewMemo.fuzzedOnly;
    let resultsStatusText = resultsViewMemo.statuses || "";
    let resultsSort = resultsViewMemo.sort || null; // { column: "status" | "size", dir: -1 | 1 } or null = original order
    let resultsStatusSet = parseStatusFilter(resultsStatusText);
    let resultsFiltersPopupOpen = false; // Results' "Filters ▾" dropdown -- same pattern as TREE's
    let resultsViewPopupOpen = false; // "View ▾": Expand all / Collapse all
    let resultsHideRulesPopupOpen = false; // "Hide rules ▾" dropdown -- the add-form AND every rule live inside it
    // Persisted via the backend (ui-prefs), not just in-session -- explicit request:
    // hide rules used to reset on every tab switch, and should survive that
    // (and an app restart, now that run_desktop.py gives WebView2 a stable
    // profile directory instead of a fresh one every launch). Keyed per
    // project+target (2026-10-01, explicit bug report) -- a single shared
    // "hideFilters" key used to mean setting a rule on ANY target applied it
    // to every other target/project too, which is not what "persists across
    // switches" was ever supposed to mean.
    // Hide rules live on the backend, per target (see results_service.set_hide_rules).
    // Filled in by loadHideRules() before the Results tab is shown.
    const resultsHideFilters = []; // [{status, size, parentPath, depth}]
    // Values of a rule taken back for editing (click on it in the list): the rebuilt add-form starts with them.
    let hideRuleDraft = null;
    // Per parent folder: how many of its direct children the Hide rules hide, shown as
    // "(10 · 3 hidden)" so the gap between the Jobs count (everything dirsearch found) and
    // the rows shown here is never a mystery. Rebuilt on every render.
    let hiddenChildCounts = new Map();
    function updateHiddenByRules() {
        hiddenChildCounts = new Map();
        if (!resultsHideFilters.length) return;
        for (const r of allResults) {
            if (!resultsHideFilters.some((f) => matchesHideFilter(r, f))) continue;
            const parentKey = parentKeyOf(r.path);
            if (parentKey !== null) hiddenChildCounts.set(parentKey, (hiddenChildCounts.get(parentKey) || 0) + 1);
        }
    }
    const hideRulesUrl = `/api/projects/${projectId}/targets/${targetId}/results/hide-rules`;
    async function loadHideRules() {
        try {
            const rules = await api(hideRulesUrl);
            if (!rules.length) {
                // Rules saved under the old per-target pref key (moved to ui-prefs at
                // startup) -- carried over once, so nothing already set is lost.
                const legacy = loadPref(`hideFilters:${projectId}/${targetId}`, []);
                if (legacy.length) {
                    rules.push(...legacy);
                    await api(hideRulesUrl, { method: "PUT", body: JSON.stringify({ rules: legacy }) });
                }
            }
            // Rules come back from the server with their Parent path filled in (see sanitize_hide_rule); the
            // legacy ones carried over just above go through it too when they are saved.
            resultsHideFilters.push(...rules.map((f) => (f.parentPath ? f : { ...f, parentPath: "/", depth: 0 })));
        } catch (e) { /* non-critical -- the tab still works, just without saved rules */ }
    }
    async function saveHideRules() {
        try {
            await api(hideRulesUrl, { method: "PUT", body: JSON.stringify({ rules: resultsHideFilters }) });
        } catch (e) {
            alert(`Could not save hide rules: ${e.message}`);
        }
    }

    // ---- Results scroll-position memory across a filter/search cycle ----
    // Explicit request: scroll down, apply a search/filter/hide-rule (the
    // now-shorter list makes the browser clamp scrollArea's own scrollTop
    // right back up), then clear it again -- the view should return to
    // where it was scrolled to before filtering, not stay clamped at the
    // top. `scrollPositions` (this file's own top-of-file per-route scroll
    // memory) can't be reused for this: its listener overwrites itself with
    // exactly that clamped value the instant the shorter list clamps it, so
    // a value captured just BEFORE the filtering state changes, independent
    // of that listener, is needed instead.
    let resultsPreFilterScrollTop = null;
    function resultsFiltersActive() {
        return !!resultsSearchQuery || showFuzzedResultsOnly || resultsStatusSet.length > 0 || resultsHideFilters.length > 0;
    }
    function withResultsFilterScrollMemory(mutate) {
        const wasActive = resultsFiltersActive();
        if (!wasActive) resultsPreFilterScrollTop = scrollArea.scrollTop;
        mutate();
        if (wasActive && !resultsFiltersActive() && resultsPreFilterScrollTop !== null) {
            const restore = resultsPreFilterScrollTop;
            resultsPreFilterScrollTop = null;
            // One frame so the now-restored (longer) list has actually
            // reflowed and is tall enough to scroll to this position again
            // -- setting it in the same tick as mutate()'s own render calls
            // it/the browser can clamp it right back down before the DOM
            // update is actually painted.
            requestAnimationFrame(() => { scrollArea.scrollTop = restore; });
        }
    }

    // depth: how many path levels below `parentPath` this rule reaches.
    // `f.depth === undefined` means a rule saved before this field existed
    // -- treated as 0 (unlimited/all descendants) so nobody's existing
    // saved rules silently start hiding less than before. A NEW rule
    // always gets an explicit depth from the add-form (1, matching its
    // own placeholder, if left blank) -- see addForm's submit handler.
    function matchesHideFilter(result, f) {
        if (f.status && !wildcardMatch(f.status, result.status)) return false;
        if (f.size && !wildcardMatch(f.size, result.size)) return false;
        if (f.parentPath) {
            const parentKey = normalizeKey(f.parentPath);
            const resultKey = normalizeKey(result.path);
            const prefix = parentKey === "/" ? "/" : `${parentKey}/`;
            if (!resultKey.startsWith(prefix) || resultKey === parentKey) return false;
            const depth = f.depth === undefined ? 0 : f.depth;
            if (depth > 0) {
                const segments = resultKey.slice(prefix.length).split("?")[0].split("/").length;
                if (segments > depth) return false;
            }
        }
        return true;
    }
    // A fuzzed folder with no result of its own (for example /api/FUZZ/crash, found as /api/v1/crash) is only a
    // synthetic row: "Fuzzed only" keeps what lies under it so that the tagged row is still drawn.
    // The parents of a fuzzed place stay too (with their own status and size when they have a result), so
    // that the fuzzed row is always shown inside its real path; their other children are not kept.
    let fuzzAncestorCache = { source: null, keys: new Set() };
    function isFuzzAncestor(path) {
        if (fuzzAncestorCache.source !== jobsByPathKey) {
            const keys = new Set();
            for (const fuzzedKey of jobsByPathKey.keys()) {
                let key = parentKeyOf(fuzzedKey);
                while (key && key !== "/") { keys.add(key); key = parentKeyOf(key); }
            }
            fuzzAncestorCache = { source: jobsByPathKey, keys };
        }
        return fuzzAncestorCache.keys.has(normalizeKey(path));
    }
    // A fuzzed folder with no result of its own (for example /api/FUZZ/crash, found as /api/v1/crash) has no row to
    // keep, so "Fuzzed only" draws it as an empty synthetic row: just the folder (and its parents), never what lies under it.
    function fuzzedFoldersWithoutResult() {
        if (!showFuzzedResultsOnly || resultsStatusSet.length) return [];
        fuzzHistoryForPath("/"); // refreshes primaryPathByKey
        const keys = [];
        for (const key of jobsByPathKey.keys()) {
            if (key === "/" || primaryPathByKey.has(key)) continue;
            if (resultsSearchQuery && !key.toLowerCase().includes(resultsSearchQuery)) continue;
            if (resultsHideFilters.some((f) => matchesHideFilter({ path: key, status: null, size: "" }, f))) continue;
            keys.push(key);
        }
        return keys;
    }
    function passesResultFilters(r) {
        if (resultsSearchQuery && !r.path.toLowerCase().includes(resultsSearchQuery)) return false;
        if (showFuzzedResultsOnly && fuzzHistoryForPath(r.path).length === 0 && !isFuzzAncestor(r.path)) return false;
        if (resultsStatusSet.length && !resultsStatusSet.some((p) => wildcardMatch(p, r.status))) return false;
        if (resultsHideFilters.some((f) => matchesHideFilter(r, f))) return false;
        return true;
    }

    function addResults(newResults, isLive, skipRender = false) {
        if (!newResults.length) return;
        // Dedup here (not just at call sites): the live SSE stream and the
        // periodic disk-poll fallback (see below) can both eventually
        // deliver the same result, and two jobs run against the same path
        // report the same path independently -- both would otherwise show
        // as duplicate rows. Dedup incrementally against the persistent
        // seenResultKeys (not a Set rebuilt from allResults every call --
        // see its own declaration comment) since a single incoming batch
        // (e.g. the initial /results fetch, which concatenates every job's
        // report) can itself contain the same finding more than once.
        //
        // Real, reported bug this fixes (2026-09-25): the key used to be
        // `r.path` alone -- "already seen this path" is NOT the same thing
        // as "already seen this exact finding". A real target routinely
        // reports the SAME path more than once with genuinely DIFFERENT
        // details (a redirect stub found by one job, a real hit at a
        // slightly different URL/status/size found by another -- e.g.
        // dirsearch's own well-known "/admin" 301 stub + "/admin/" 200 real
        // hit pair), and the path-only key silently discarded every one of
        // those after the first, forever -- a genuine, reported data-loss
        // bug ("the tool must show ALL the results"), not
        // acceptable dedup behavior. The key now folds in every field that
        // makes two entries the SAME finding (status/size/redirect/url) --
        // two results only ever collapse into one when they'd render
        // completely identically anyway.
        const deduped = [];
        for (const r of newResults) {
            const key = `${r.path}\u0000${r.status}\u0000${r.size}\u0000${r.redirect || ""}\u0000${r.url}`;
            if (seenResultKeys.has(key)) continue;
            seenResultKeys.add(key);
            deduped.push(r);
        }
        newResults = deduped;
        if (!newResults.length) return;
        for (const r of newResults) {
            allResults.push(r);
            if (!isLive) continue;
            newlyArrivedPaths.add(r.path);
            // Walk up and re-open EVERY ancestor group (real or synthetic --
            // buildPathHierarchy() synthesizes a node for every intermediate
            // segment now), not just the immediate one, so a newly arrived
            // deeply-nested result is actually visible, not hidden several
            // collapsed levels down. Gated on `isLive` -- real, reported bug
            // this fixes: `seenResultKeys`/`allResults` are function-local
            // to renderWorkspace, so they start empty on every single visit
            // to the Results tab, not just once per app session. Before this
            // gate, THE INITIAL BULK LOAD (isLive: false, called fresh every
            // time) treated every already-known result as "newly arrived"
            // and ran this same re-open loop for all of them, silently
            // undoing whatever the user had manually collapsed the moment
            // they left and came back to the tab -- expand/collapse state
            // (backed by the backend ui-prefs, see toggleCollapsed()) was never
            // actually being lost, it was being overwritten right back open
            // on the very next render.
            let key = parentKeyOf(r.path);
            while (key && key !== "/") {
                collapsedParents.delete(key);
                key = parentKeyOf(key);
            }
        }
        // Coalesced to at most once per animation frame (not a synchronous
        // render here) -- job.result can fire several times a second while
        // a job is running, and a full table rebuild on every single one
        // got noticeably slow with thousands of existing rows. Every other
        // renderResultsTree() call site (a click, a filter change) stays
        // synchronous -- those never fire faster than a human can click.
        if (!skipRender) scheduleRenderResultsTree();
    }

    // `parentPath` is this row's own immediate parent's path (null at
    // depth 0) -- used only to compute displayPath (the segment shown),
    // never for indentation itself (that's --depth, set on the cell below).
    function buildResultRow(result, depth, childCount, parentPath, connector, hiddenCount = 0) {
        // computeDisplaySegment -- no leading "/" ever (this is a relative
        // segment shown next to its own indentation/connector, the leading
        // slash was never actually needed to read it correctly), a
        // trailing "/" only when this path is itself a directory (has
        // children, or dirsearch's own raw hit already had one -- e.g. a
        // real "/admin/" 200, not the synthetic ancestor implied by a
        // deeper path). Explicit request, correcting an earlier attempt
        // that added a leading slash instead.
        const isDirectory = childCount > 0 || result.path.endsWith("/");
        const displayPath = computeDisplaySegment(result.path, parentPath, isDirectory);
        const ownKey = normalizeKey(result.path);

        // The connector (├──/└──/│ -- see treeConnectorFor()) and the rest
        // (arrow/path/hint/Fuzzed tag) sit in two flex siblings now, NOT
        // plain inline flow -- real, reported bug that fixed: a long path
        // wrapping onto a 2nd line used to start back at the cell's own
        // left edge, cutting straight across the connector/tree-lines below
        // it instead of staying indented under its own position. A flex
        // item's own wrapped text always stays inside that item's box, to
        // the right of its (flex-shrink: 0, never-wraps) prefix sibling --
        // the inner div, not the <td> itself, same reasoning as
        // .tree-note-cell-inner elsewhere (keeps the column's own
        // table-layout: fixed width unaffected).
        const pathCell = h("td", {});
        const pathCellInner = h("div", { class: "tree-path-cell-inner" });
        pathCell.appendChild(pathCellInner);
        const pathPrefix = h("span", { class: "tree-path-prefix" });
        pathCellInner.appendChild(pathPrefix);
        appendConnectorUnits(pathPrefix, connector);
        if (childCount > 0) {
            const collapsed = collapsedParents.has(ownKey);
            const arrow = h("button", {
                type: "button", class: "result-expand", title: "Expand/collapse",
                text: collapsed ? "▸" : "▾",
            });
            arrow.addEventListener("click", (e) => {
                e.stopPropagation();
                toggleCollapsed(collapsedRouteKey, ownKey);
                renderResultsTree();
            });
            placeExpandArrow(pathPrefix, arrow);
        }
        const pathContent = h("span", { class: "tree-path-content" });
        pathCellInner.appendChild(pathContent);
        const link = h("a", {
            class: "result-path-link", href: "#", text: displayPath, title: result.url,
        });
        link.addEventListener("click", (e) => {
            e.preventDefault();
            openResultUrl(result.url);
        });
        attachCopyPathContextMenu(link, () => result.path);
        pathContent.appendChild(link);
        if (childCount > 0 || hiddenCount > 0) {
            const hiddenNote = hiddenCount > 0 ? `${childCount > 0 ? " · " : ""}${hiddenCount} hidden` : "";
            const counts = h("span", {
                class: "hint", text: ` (${childCount > 0 ? childCount : ""}${hiddenNote})`,
            });
            pathContent.appendChild(counts);
        }
        const history = fuzzHistoryForPath(result.path);
        if (history.length) {
            // No wordlist/extensions detail next to the tag here (unlike
            // TREE) -- just "Fuzzed"; the detail is one click away, in the
            // history table the tag opens.
            pathContent.appendChild(buildFuzzedTagButton(null, openHistoryPath === result.path, () => {
                openHistoryPath = openHistoryPath === result.path ? null : result.path;
                renderResultsTree();
            }));
        }

        // NEW lives here now (2026-09-26, explicit request: "on the far
        // right"), not the Status cell -- the inner div (not the <td>
        // itself, same reasoning as .tree-note-cell-inner) lets the badge
        // sit flush at the row's own right edge via margin-left: auto,
        // whether or not a redirect link is also present in this same cell.
        const redirectCell = h("td", {});
        const redirectInner = h("div", { class: "result-redirect-cell-inner" });
        redirectCell.appendChild(redirectInner);
        if (result.redirect) {
            // result.redirect can be relative (dirsearch reports it exactly
            // as the server's Location header, which isn't always
            // absolute) -- resolve it against this row's own absolute URL.
            // When that resolves to a DIFFERENT host or port, showing just
            // the path (e.g. "/new-service") would hide that the redirect
            // actually leaves this target's origin -- pentest-relevant, and
            // easy to miss -- so show the full absolute URL in that case
            // instead, with a distinct color as a visual flag.
            let resolved = null;
            try { resolved = new URL(result.redirect, result.url); } catch (e) { /* malformed Location header */ }
            const sourceOrigin = new URL(result.url).origin;
            const crossOrigin = resolved && resolved.origin !== sourceOrigin;
            // Same origin: always just the path, even if dirsearch's raw
            // Location header happened to be a full absolute URL -- the
            // full URL is reserved for actually flagging a cross-origin
            // redirect (different host/port), not shown when it's
            // identical to where this result itself lives.
            const label = resolved
                ? (crossOrigin ? resolved.href : `${resolved.pathname}${resolved.search}${resolved.hash}`)
                : result.redirect;

            const redirectLink = h("a", {
                class: `result-redirect-link${crossOrigin ? " redirect-cross-origin" : ""}`,
                href: "#", text: label,
                // Always the full resolved absolute URL, even when the
                // visible label is the shorter raw (possibly relative)
                // redirect string -- matches how the Path column's own
                // tooltip always shows the full URL too.
                title: crossOrigin
                    ? `Redirects off-target to a different host/port: ${resolved.href}`
                    : (resolved ? resolved.href : label),
            });
            redirectLink.addEventListener("click", (e) => {
                e.preventDefault();
                if (resolved) openResultUrl(resolved.href);
            });
            redirectInner.appendChild(redirectLink);
        }
        if (result.is_new) {
            redirectInner.appendChild(h("span", { class: "new-badge", title: "New since you last opened Results", text: "NEW" }));
        }

        // Synthetic ancestor (never actually discovered/fuzzed by
        // dirsearch, just an implied path segment -- see
        // buildPathHierarchy()) has no real status/size to show.
        const statusCell = result.synthetic
            ? h("td", {}, [h("span", { class: "hint tree-status-empty", text: "—" })])
            : h("td", {}, [h("span", { class: statusClass(result.status), text: String(result.status) })]);

        const fuzzOpen = fuzzLauncher.isOpen(result.path);
        const fuzzActionBtn = h("button", {
            type: "button", class: `icon-btn${fuzzOpen ? " fuzz-active" : ""}`,
            title: "Fuzz this path",
            onclick: () => fuzzLauncher.toggle(result.path),
        });
        fuzzActionBtn.innerHTML = fuzzOpen ? LIGHTNING_FILLED_ICON_SVG : LIGHTNING_OUTLINE_ICON_SVG;

        const treeNode = treeNodesByPath.get(result.path);
        const addToTreeBtn = h("button", {
            type: "button", class: `icon-btn${treeNode ? " in-tree" : ""}`,
            title: treeNode ? "In TREE — click to remove" : "Add to TREE",
            onclick: async (e) => {
                const btn = e.currentTarget;
                const existing = treeNodesByPath.get(result.path);
                if (existing) {
                    if (!confirm(
                        `Remove ${result.path} from the tree? Any notes saved on it in TREE will be lost.`
                    )) return;
                    try {
                        await api(`/api/projects/${projectId}/targets/${targetId}/tree/${existing.id}`, {
                            method: "DELETE",
                        });
                        treeNodesByPath.delete(result.path);
                        btn.classList.remove("in-tree");
                        btn.title = "Add to TREE";
                        btn.innerHTML = TREE_OUTLINE_ICON_SVG;
                    } catch (err) {
                        alert(`Could not remove from tree: ${err.message}`);
                    }
                    return;
                }
                try {
                    const node = await api(`/api/projects/${projectId}/targets/${targetId}/tree/from-result`, {
                        method: "POST",
                        body: JSON.stringify({
                            path: result.path, status: result.status,
                            size: result.size || null, job_id: result.job_id,
                        }),
                    });
                    treeNodesByPath.set(result.path, node);
                    btn.classList.add("in-tree");
                    btn.title = "In TREE — click to remove";
                    btn.innerHTML = TREE_FILLED_ICON_SVG;
                } catch (err) {
                    alert(`Could not add to tree: ${err.message}`);
                }
            },
        });
        addToTreeBtn.innerHTML = treeNode ? TREE_FILLED_ICON_SVG : TREE_OUTLINE_ICON_SVG;
        const actionsCell = h("td", { class: "result-actions" }, [fuzzActionBtn, addToTreeBtn]);

        const classes = newlyArrivedPaths.has(result.path) ? "new-row" : "";
        const rows = [h("tr", { class: classes }, [
            statusCell,
            h("td", { text: result.size || "" }),
            actionsCell,
            pathCell,
            redirectCell,
        ])];
        if (fuzzLauncher.isOpen(result.path)) {
            rows.push(buildInlineFuzzLauncherRow(5, fuzzLauncher.get(result.path)));
        }
        if (openHistoryPath === result.path) {
            rows.push(buildFuzzHistoryRow(5, history));
        }
        return rows;
    }

    function onDocumentClickCloseResultsHistory(e) {
        if (!document.body.contains(resultsBody)) {
            document.removeEventListener("click", onDocumentClickCloseResultsHistory);
            return;
        }
        if (openHistoryPath === null) return;
        if (e.target.closest(".fuzz-history-toggle") || e.target.closest(".fuzz-history-row")) return;
        openHistoryPath = null;
        renderResultsTree();
    }
    document.addEventListener("click", onDocumentClickCloseResultsHistory);

    function onDocumentClickCloseJobInfo(e) {
        if (!document.body.contains(jobsSection)) {
            document.removeEventListener("click", onDocumentClickCloseJobInfo);
            return;
        }
        if (openResumeMenuId !== null && !e.target.closest(".resume-gear-wrap")) {
            openResumeMenuId = null;
            refreshJobs();
        }
        if (openJobInfoId === null) return;
        if (e.target.closest(".job-info-btn") || e.target.closest(".fuzz-history-row")) return;
        openJobInfoId = null;
        refreshJobs();
    }
    document.addEventListener("click", onDocumentClickCloseJobInfo);

    // A path segment implied by a real result's path (e.g. fuzzing
    // straight at /a/b/c never independently discovers /a or /a/b) but
    // never itself discovered by dirsearch -- no real status/size/redirect,
    // but still a real, addressable URL: Fuzz/Add-to-tree stay available.
    function makeSyntheticResult(path) {
        let url;
        try { url = new URL(path, target.base_url).href; } catch (e) { url = target.base_url; }
        return { path, url, status: null, size: "", redirect: null, is_new: false, job_id: null, synthetic: true };
    }

    function appendHierarchyRows(hierarchy, node, depth, parentPath, prefix, isLast) {
        const children = hierarchy.childrenOf.get(node.key) || [];
        // The "(N)" next to a folder counts RESULTS, not tree positions: a 301
        // stub "x" and its directory "x/" share one position but are two
        // distinct results, so each one counts.
        const childResultCount = children.reduce((sum, child) => sum + child.items.length, 0);
        // Every genuinely distinct result at this position gets its own row
        // now (2026-09-25 -- see buildPathHierarchy's own comment), sharing
        // this one connector/indent since they occupy the same tree
        // position -- only the LAST one carries the expand arrow/child
        // count, so children render (and collapse) exactly once per
        // position, not once per item sharing it.
        // The row carrying the arrow/children is the LAST one, so when a 301
        // stub "x" and its directory "x/" share a position the directory goes
        // last (stable sort) -- otherwise the children hung off the stub while
        // the "Fuzzed" tag (exact path) sat on the directory row above it.
        const items = node.items.length > 1
            ? node.items.slice().sort((a, b) => Number(a.path.endsWith("/")) - Number(b.path.endsWith("/")))
            : node.items;
        items.forEach((item, i) => {
            const isLastItem = i === items.length - 1;
            // Only the bottom item of a shared position closes the branch (└);
            // the ones above it continue it (├) -- otherwise "x" and "x/" both
            // drew └ and the line looked broken.
            const connector = treeConnectorFor(depth, prefix, isLastItem ? isLast : false);
            resultsPlan.push(() => buildResultRow(item, depth, isLastItem ? childResultCount : 0, parentPath, connector, isLastItem ? (hiddenChildCounts.get(node.key) || 0) : 0));
            resultsPlanKeys.push(node.key);
            resultsPlanPaths.push(item.path);
            resultsPlanSeenKeys.push(item.seen_key);
        });
        if (children.length && !collapsedParents.has(node.key)) {
            const childPrefix = treeChildPrefixFor(depth, prefix, isLast);
            children.forEach((child, i) => {
                appendHierarchyRows(hierarchy, child, depth + 1, node.path, childPrefix, i === children.length - 1);
            });
        }
    }

    function renderResultsTree() {
        resultsPlan = [];
        resultsPlanKeys = [];
        resultsPlanPaths = [];
        resultsPlanSeenKeys = [];
        // Filtering happens on the flat list, before grouping: if a filter
        // hides an ancestor, its still-visible descendants just render as
        // their own top-level entries instead of disappearing too.
        const visibleResults = allResults.filter(passesResultFilters);
        updateHiddenByRules();
        const hierarchy = buildPathHierarchy(visibleResults, makeSyntheticResult, resultsSort, fuzzedFoldersWithoutResult());
        lastResultsHierarchy = hierarchy;

        hierarchy.topLevel.forEach((top, i) => {
            appendHierarchyRows(hierarchy, top, 0, null, "", i === hierarchy.topLevel.length - 1);
        });

        paintResultsWindow();
        newlyArrivedPaths.clear(); // don't re-flash on the next unrelated render
    }

    // Scrolls Results to `path`'s own row, expanding exactly its direct
    // children -- any grandchildren (children of those children) are forced
    // collapsed, so this always reveals exactly one level deep, regardless
    // of whatever was expanded/collapsed before (explicit request: clicking
    // a Results count in a Fuzzed-history panel, from JOBS or TREE).
    function revealResultsPath(path) {
        const key = normalizeKey(path);
        let ancestorKey = parentKeyOf(key);
        while (ancestorKey && ancestorKey !== "/") {
            collapsedParents.delete(ancestorKey);
            ancestorKey = parentKeyOf(ancestorKey);
        }
        collapsedParents.delete(key); // this path's own direct children: expanded
        if (lastResultsHierarchy) {
            const children = lastResultsHierarchy.childrenOf.get(key) || [];
            for (const child of children) {
                // A child that itself has children: force it closed, every time.
                if ((lastResultsHierarchy.childrenOf.get(child.key) || []).length) collapsedParents.add(child.key);
            }
        }
        savePref(`collapsed:${collapsedRouteKey}`, [...collapsedParents]);
        renderResultsTree();

        // The root has no row of its own in Results: its "results" are the whole list.
        if (key === "/") {
            scrollArea.scrollTop = 0;
            paintResultsWindow(false);
            return;
        }
        // Which row? A key can hold two real rows -- the 301 stub "/api" and
        // the real directory "/api/" (the one that carries the children). The
        // one whose RAW path equals what was fuzzed goes first ("path/" when
        // "path/" was fuzzed, "path" when "path" was); otherwise the last row
        // of the position, which is the one with the children.
        const candidates = [];
        resultsPlanKeys.forEach((k, i) => { if (k === key) candidates.push(i); });
        if (!candidates.length || !resultsBody.parentElement) return;
        const index = candidates.find((i) => resultsPlanPaths[i] === path) ?? candidates[candidates.length - 1];
        // The workspace tabs bar + this filter toolbar are `position: sticky`
        // INSIDE scrollArea, so once scrolled they cover the top
        // `tabs + toolbar` px of the viewport. The target row must land flush
        // BELOW them, as the first visible row, with its children right after
        // it and nothing of the rows before it peeking in (unless the list is
        // too short to scroll that far, where the browser's clamping applies).
        //
        // Converges by measuring, not by trusting an estimate: if the row is
        // not painted yet, jump to the best estimate (measured heights where
        // known) and paint; once painted, move by exactly how far it really is
        // from its place and repaint, until it sits there.
        for (let pass = 0; pass < 10; pass++) {
            const row = resultsBody.querySelector(`[data-plan-index="${index}"]`);
            if (!row) {
                scrollArea.scrollTop = Math.max(0, bodyTop() + entryOffsets()[index] - (stuckBottom() - areaTop()));
                paintResultsWindow(false);
                continue;
            }
            const delta = row.getBoundingClientRect().top - stuckBottom();
            if (Math.abs(delta) < 0.5) break;
            scrollArea.scrollTop += delta;
            paintResultsWindow(false);
        }
    }
    resultsReveal = (path) => revealResultsPath(path);

    // Builds only the plan entries inside the viewport (plus overscan) and
    // pads the rest with two spacer rows, so the scrollbar still reflects the
    // full list. The viewport position is read from the live page, so this
    // is only meaningful once the table is actually mounted -- render() calls
    // resultsRepaint() again right after it restores the scroll position.
    // ---- geometry helpers (viewport coordinates unless stated) ----
    const areaTop = () => scrollArea.getBoundingClientRect().top;
    // Where the sticky tabs bar + filter toolbar end: rows are hidden above it.
    const stuckBottom = () => areaTop() + tabs.getBoundingClientRect().height + filterBarContainer.getBoundingClientRect().height;
    // The tbody's own top within the scroll area's content (excludes the column-header row).
    const bodyTop = () => resultsBody.getBoundingClientRect().top - areaTop() + scrollArea.scrollTop;
    const entryId = (i) => `${resultsPlanKeys[i]}|${resultsPlanPaths[i]}`;
    const entryHeight = (i) => entryHeights.get(entryId(i)) ?? resultsRowHeight;
    // offsets[i] = where plan entry i starts inside the tbody, offsets[n] = total height.
    function entryOffsets() {
        const offsets = new Array(resultsPlan.length + 1);
        offsets[0] = 0;
        for (let i = 0; i < resultsPlan.length; i++) offsets[i + 1] = offsets[i] + entryHeight(i);
        return offsets;
    }
    function onResultsResize() {
        if (!resultsBody.isConnected) { window.removeEventListener("resize", onResultsResize); return; }
        entryHeights.clear(); // line wrapping depends on the width
    }
    window.addEventListener("resize", onResultsResize);

    // `keepAnchor` (default): the first row visible below the sticky bars stays
    // exactly where it is on screen across the repaint. Rows that were never
    // painted are only an estimate until they appear; without this, the moment
    // they do appear (real, taller height than estimated) everything below
    // them jumps. revealResultsPath() passes false: it positions things itself.
    function paintResultsWindow(keepAnchor = true) {
        // Not mounted (e.g. JOBS/TREE is showing, or a job's delete re-renders
        // this off-screen) -- nothing to paint into.
        if (!resultsBody.parentElement) return;
        const n = resultsPlan.length;
        // Read the layout BEFORE clearing the body: reading it while the table is
        // empty forces a layout that clamps scrollTop to 0 and loses the position.
        const top = bodyTop();
        let anchorIndex = null;
        let anchorSub = 0; // which of the entry's rows it is (an open Fuzzed panel or launcher is a second row of the same entry)
        let anchorOffset = 0;
        if (keepAnchor && n) {
            let barBottom = null; // only measured once rows exist, i.e. long after the toolbar was built
            let seenIndex = null;
            let sub = 0;
            for (const row of resultsBody.children) {
                if (row.dataset.planIndex === undefined) continue; // a spacer
                sub = row.dataset.planIndex === seenIndex ? sub + 1 : 0;
                seenIndex = row.dataset.planIndex;
                if (barBottom === null) barBottom = stuckBottom();
                const rect = row.getBoundingClientRect();
                if (rect.bottom > barBottom + 0.5) { anchorIndex = row.dataset.planIndex; anchorSub = sub; anchorOffset = rect.top - barBottom; break; }
            }
        }
        const offsets = entryOffsets();
        // Largest entry index whose start is at or above y (binary search).
        const indexAt = (y) => {
            let lo = 0, hi = n;
            while (lo < hi) {
                const mid = (lo + hi + 1) >> 1;
                if (offsets[mid] <= y) lo = mid; else hi = mid - 1;
            }
            return lo;
        };
        const viewTop = scrollArea.scrollTop - top;
        const first = Math.max(0, indexAt(viewTop) - RESULTS_OVERSCAN);
        const last = Math.min(n, indexAt(viewTop + scrollArea.clientHeight) + 1 + RESULTS_OVERSCAN);
        resultsBody.innerHTML = "";
        if (!n) {
            if (allResults.length) {
                resultsBody.appendChild(h("tr", {}, [
                    h("td", { colspan: "5", class: "empty", text: "No results match your filters." }),
                ]));
            }
            return;
        }
        const spacer = (px) => h("tr", { class: "results-spacer" }, [h("td", { colspan: "5", style: `height:${px}px;padding:0;border:0` })]);
        if (first > 0) resultsBody.appendChild(spacer(offsets[first]));
        for (let i = first; i < last; i++) {
            for (const row of resultsPlan[i]()) {
                row.dataset.planIndex = String(i); // lets revealResultsPath() find where an entry really painted
                resultsBody.appendChild(row);
            }
            if (resultsPlanSeenKeys[i]) visitedSeenKeys.add(resultsPlanSeenKeys[i]);
        }
        if (last < n) resultsBody.appendChild(spacer(offsets[n] - offsets[last]));
        // Record what actually painted: each entry's real height (an entry can
        // be several <tr>), and their average as the fallback for unmeasured ones.
        // Only measure once the table is in the real page: while the page is
        // still being built it lives in a hidden scratch container with a
        // different width, where text wraps differently, and those heights
        // would poison every offset computed from them.
        const painted = new Map();
        if (scrollArea.contains(resultsBody)) {
            for (const row of resultsBody.children) {
                if (row.dataset.planIndex === undefined) continue;
                painted.set(row.dataset.planIndex, (painted.get(row.dataset.planIndex) || 0) + row.getBoundingClientRect().height);
            }
        }
        let sum = 0;
        for (const [index, height] of painted) { entryHeights.set(entryId(Number(index)), height); sum += height; }
        if (painted.size) resultsRowHeight = Math.max(12, sum / painted.size);
        if (anchorIndex !== null) {
            const row = resultsBody.querySelectorAll(`[data-plan-index="${anchorIndex}"]`)[anchorSub];
            if (row) {
                const shift = row.getBoundingClientRect().top - stuckBottom() - anchorOffset;
                if (Math.abs(shift) > 0.5) scrollArea.scrollTop += shift;
            }
        }
    }

    let resultsRepaintQueued = false;
    function onResultsScroll() {
        if (!resultsBody.isConnected) { scrollArea.removeEventListener("scroll", onResultsScroll); return; }
        if (resultsRepaintQueued) return;
        resultsRepaintQueued = true;
        requestAnimationFrame(() => { resultsRepaintQueued = false; paintResultsWindow(); });
    }
    scrollArea.addEventListener("scroll", onResultsScroll);
    resultsRepaint = () => paintResultsWindow();

    // Coalesces bursts of addResults() calls (job.result can fire several
    // times a second) into at most one actual rebuild per animation frame --
    // see addResults()'s own comment for why this exists.
    let resultsRenderScheduled = false;
    function scheduleRenderResultsTree() {
        if (resultsRenderScheduled) return;
        resultsRenderScheduled = true;
        requestAnimationFrame(() => {
            resultsRenderScheduled = false;
            renderResultsTree();
        });
    }

    async function loadResults(skipRender = false) {
        // Not a reset-and-reload: this doubles as a periodic live-results
        // fallback (see below), and addResults() dedups against what's
        // already shown, so re-fetching the full list repeatedly is safe
        // and won't spuriously re-expand a group the user just collapsed.
        const results = await api(`/api/projects/${projectId}/targets/${targetId}/results`);
        addResults(results, false, skipRender);
    }

    // Persistent NEW marker (2026-09-26 behavior change): only marking
    // Results as "seen" while the Results tab is actually the one mounted --
    // staying on JOBS or TREE must not silently clear NEW badges the
    // pentester hasn't had a chance to look at yet. The actual mark-seen
    // call now fires on LEAVING (render()'s own activeResultsView hook), not
    // here on entering -- this just registers that Results is the one
    // currently mounted, so render() knows to fire it once the pentester
    // navigates away.
    function markResultsSeenOnLeave() {
        if (tab !== "results") return;
        // getKeys reads visitedSeenKeys lazily (at the moment of leaving, not
        // now) -- it keeps accumulating every real result actually painted
        // on screen for as long as this visit lasts.
        activeResultsView = { projectId, targetId, getKeys: () => [...visitedSeenKeys] };
    }

    // Only Results uses this (TREE has its own instance, scoped inside
    // renderTreeSection) -- cheap to construct either way, nothing async
    // happens until toggle() is actually called.
    const fuzzLauncher = createInlineFuzzLauncherManager(projectId, targetId, renderResultsTree, refreshJobs);

    // ---- Results filter bar: search + "Fuzzed" toggle + composable "hide"
    // rules (status/size/parent path), e.g. hiding every 404, 3KB result
    // under /admin/. Rebuilt (not just re-rendered) whenever a chip is
    // added/removed/toggled -- typing in the search box itself never
    // rebuilds this, so it never loses focus mid-keystroke. ----
    const filterBarContainer = h("div", { class: "results-toolbar-sticky" });
    function renderResultsFilterUI() {
        filterBarContainer.innerHTML = "";
        const bar = h("div", { class: "filter-bar" });

        const { element: searchInputEl, input: searchInput } = buildSearchInput({
            value: resultsSearchQuery, placeholder: "Search path…",
        });
        searchInput.addEventListener("input", () => {
            withResultsFilterScrollMemory(() => {
                resultsSearchQuery = searchInput.value.trim().toLowerCase();
                resultsViewMemo.search = resultsSearchQuery;
                savePref(resultsViewKey, resultsViewMemo);
                renderResultsTree();
            });
        });
        bar.appendChild(searchInputEl);

        // Same "Filters ▾" dropdown pattern as TREE -- just the "Fuzzed"
        // toggle inside it for now, room to grow without cluttering the row.
        // Same active/count treatment as "Hide rules ▾" when one or more of
        // its own toggles are on.
        // Each status code counts on its own ("200,302" = 2, not 1).
        const activeFiltersCount = (showFuzzedResultsOnly ? 1 : 0) + resultsStatusSet.length;
        const filtersToggleBtn = h("button", {
            type: "button", class: `filter-chip${activeFiltersCount ? " active" : ""}`,
            text: `Filters ▾${activeFiltersCount ? ` (${activeFiltersCount})` : ""}`,
        });
        const filtersPopup = h("div", { class: "filters-popup" });
        if (!resultsFiltersPopupOpen) filtersPopup.setAttribute("hidden", "hidden");
        filtersPopup.appendChild(h("button", {
            type: "button", class: `filter-chip${showFuzzedResultsOnly ? " active" : ""}`, text: "Fuzzed",
            onclick: () => {
                withResultsFilterScrollMemory(() => {
                    showFuzzedResultsOnly = !showFuzzedResultsOnly;
                    resultsViewMemo.fuzzedOnly = showFuzzedResultsOnly;
                    savePref(resultsViewKey, resultsViewMemo);
                    renderResultsFilterUI();
                    renderResultsTree();
                });
            },
        }));
        const statusFilterInput = h("input", {
            class: `filter-status-input${resultsStatusText.trim() ? " active" : ""}`,
            placeholder: "e.g. 200,301", value: resultsStatusText,
            title: "e.g. 200,301 or 2**",
        });
        statusFilterInput.addEventListener("input", () => {
            // Deliberately NOT renderResultsFilterUI() here -- that would rebuild
            // this input mid-typing. Update the toggle's own count in place instead.
            withResultsFilterScrollMemory(() => {
                resultsStatusText = statusFilterInput.value;
                resultsStatusSet = parseStatusFilter(resultsStatusText);
                resultsViewMemo.statuses = resultsStatusText;
                savePref(resultsViewKey, resultsViewMemo);
                statusFilterInput.classList.toggle("active", resultsStatusText.trim().length > 0);
                const n = (showFuzzedResultsOnly ? 1 : 0) + resultsStatusSet.length;
                filtersToggleBtn.textContent = `Filters ▾${n ? ` (${n})` : ""}`;
                filtersToggleBtn.classList.toggle("active", n > 0);
                renderResultsTree();
            });
        });
        filtersPopup.appendChild(h("label", { class: "filter-status-row" }, [h("span", { text: "Status:" }), statusFilterInput]));

        filtersToggleBtn.addEventListener("click", (e) => {
            e.stopPropagation();
            resultsFiltersPopupOpen = !resultsFiltersPopupOpen;
            // Never both open at once -- opening one closes the other.
            if (resultsFiltersPopupOpen) { resultsHideRulesPopupOpen = false; resultsViewPopupOpen = false; }
            renderResultsFilterUI();
        });
        bar.appendChild(h("div", { class: "filters-dropdown" }, [filtersToggleBtn, filtersPopup]));

        // "Hide rules ▾" -- its own dropdown, separate from "Filters": the
        // add-form (Status/Size/Parent path + the "+ Hide" button) AND
        // every already-added rule both live inside it, hidden together
        // until opened, each added rule stacking below the form instead of
        // spilling out into the main toolbar row.
        const hideToggleBtn = h("button", {
            type: "button", class: `filter-chip${resultsHideFilters.length ? " active" : ""}`,
            text: `Hide rules ▾${resultsHideFilters.length ? ` (${resultsHideFilters.length})` : ""}`,
        });
        const hidePopup = h("div", { class: "filters-popup hide-rules-popup" });
        if (!resultsHideRulesPopupOpen) hidePopup.setAttribute("hidden", "hidden");

        const draft = hideRuleDraft;
        hideRuleDraft = null;
        const statusInput = h("input", { placeholder: "Status", title: "e.g. 404 or 4**", value: draft ? draft.status : "" });
        const sizeInput = h("input", { placeholder: "Size", title: "e.g. 3KB or 1*KB", value: draft ? draft.size : "" });
        // 50% wider than Status/Size, per explicit request -- a parent
        // path is typically the longest of the three values.
        const parentInput = h("input", { class: "filter-parent-input", placeholder: "Parent path", title: "e.g. /admin/ (empty: /)", value: draft ? draft.parentPath : "" });
        const depthInput = h("input", { type: "number", min: "0", class: "filter-depth-input", placeholder: "1", value: draft ? draft.depth : "" });
        attachTooltip(
            depthInput,
            "How many path levels below \"Parent path\" this rule hides. 1 (default) = direct "
                + "children only. Set to 0 to hide every descendant, no matter how deep.",
            280,
        );
        const addHideButton = h("button", { type: "submit", text: "+ Hide" });
        const addForm = h("form", { class: "filter-add-form" }, [
            statusInput, sizeInput, parentInput, depthInput, addHideButton,
        ]);
        addForm.addEventListener("submit", (e) => {
            e.preventDefault();
            const depthRaw = depthInput.value.trim();
            // Empty fields take their defaults, so the rule (and its chip) always says where it applies: Parent
            // path "/" and Depth 1, i.e. the top level of the list (explicit request, 2026-12-11).
            const f = {
                status: statusInput.value.trim(), size: sizeInput.value.trim(), parentPath: parentInput.value.trim() || "/",
                depth: depthRaw ? Number(depthRaw) : 1,
            };
            if (!f.status && !f.size && !parentInput.value.trim()) {
                setFieldWarning(addHideButton, "Fill in at least one of Status, Size or Parent path.",
                    { also: [statusInput, sizeInput, parentInput], outline: false });
                return;
            }
            withResultsFilterScrollMemory(() => {
                resultsHideFilters.push(f);
                saveHideRules();
                renderResultsFilterUI();
                renderResultsTree();
            });
        });
        hidePopup.appendChild(addForm);

        // Wrapped as many-per-row (not one full-width row each) in its own
        // flex-wrap container, kept separate from the add-form above it.
        const chipsRow = h("div", { class: "hide-rules-chips" });
        for (const f of resultsHideFilters) {
            const depthSuffix = !f.parentPath ? null
                : (f.depth === undefined || f.depth === 0) ? "all descendants"
                : `depth ${f.depth}`; // explicit request: depth 1 reads as "depth 1", same as 2/3/...
            const label = [
                f.status && `status ${f.status}`, f.size,
                f.parentPath && (depthSuffix ? `${f.parentPath} (${depthSuffix})` : f.parentPath),
            ].filter(Boolean).join(" · ");
            const ruleChip = h("span", {
                class: "filter-chip-remove editable",
                title: "Click to edit: the rule is removed and its values go back to the form",
            }, [
                document.createTextNode(label),
                h("button", {
                    type: "button", text: "✕", title: "Remove filter",
                    onclick: (e) => {
                        e.stopPropagation(); // the ✕ only removes; clicking the rule itself edits it
                        withResultsFilterScrollMemory(() => {
                            const idx = resultsHideFilters.indexOf(f);
                            if (idx !== -1) resultsHideFilters.splice(idx, 1);
                            saveHideRules();
                            renderResultsFilterUI();
                            renderResultsTree();
                        });
                    },
                }),
            ]);
            ruleChip.addEventListener("click", () => {
                withResultsFilterScrollMemory(() => {
                    const idx = resultsHideFilters.indexOf(f);
                    if (idx !== -1) resultsHideFilters.splice(idx, 1);
                    hideRuleDraft = {
                        status: f.status || "", size: f.size || "", parentPath: f.parentPath || "/",
                        depth: String(f.depth === undefined ? 0 : f.depth),
                    };
                    saveHideRules();
                    renderResultsFilterUI();
                    renderResultsTree();
                });
                const firstField = filterBarContainer.querySelector(".hide-rules-popup .filter-add-form input");
                if (firstField) firstField.focus();
            });
            chipsRow.appendChild(ruleChip);
        }
        hidePopup.appendChild(chipsRow);
        hideToggleBtn.addEventListener("click", (e) => {
            e.stopPropagation();
            resultsHideRulesPopupOpen = !resultsHideRulesPopupOpen;
            // Never both open at once -- opening one closes the other.
            if (resultsHideRulesPopupOpen) { resultsFiltersPopupOpen = false; resultsViewPopupOpen = false; }
            renderResultsFilterUI();
        });
        bar.appendChild(h("div", { class: "filters-dropdown" }, [hideToggleBtn, hidePopup]));

        // "View ▾", right after Hide rules: expand or collapse every group of the list at once.
        bar.appendChild(buildViewDropdown({
            isOpen: resultsViewPopupOpen,
            onToggle: (open) => {
                resultsViewPopupOpen = open;
                if (open) { resultsFiltersPopupOpen = false; resultsHideRulesPopupOpen = false; }
                renderResultsFilterUI();
            },
            onExpandAll: () => { expandAllGroups(collapsedRouteKey); renderResultsTree(); },
            onCollapseAll: () => { collapseAllGroups(collapsedRouteKey, lastResultsHierarchy); renderResultsTree(); },
        }).element);

        filterBarContainer.appendChild(bar);
    }
    function onDocumentClickCloseResultsFilters(e) {
        if (!document.body.contains(filterBarContainer)) {
            document.removeEventListener("click", onDocumentClickCloseResultsFilters);
            return;
        }
        if (e.target.closest(".filters-dropdown")) return; // each dropdown's own toggle handles its own clicks
        let changed = false;
        if (resultsFiltersPopupOpen) { resultsFiltersPopupOpen = false; changed = true; }
        if (resultsHideRulesPopupOpen) { resultsHideRulesPopupOpen = false; changed = true; }
        if (resultsViewPopupOpen) { resultsViewPopupOpen = false; changed = true; }
        if (changed) renderResultsFilterUI();
    }
    document.addEventListener("click", onDocumentClickCloseResultsFilters);

    let treeRefresh = null; // set below if this is the TREE tab -- lets the SSE job-event listener refresh it live

    if (tab === "jobs") {
        const { element: newFuzzForm } = await buildNewFuzzForm(projectId, targetId, refreshJobs);
        app.appendChild(h("section", {}, [
            h("h2", {}, [
                document.createTextNode("New Fuzz "),
                h("span", { class: "section-subtitle", text: "(Set default options for this target)" }),
            ]),
            newFuzzForm,
        ]));
        app.appendChild(h("section", {}, [h("h2", { text: "Running / Jobs" }), jobsSection]));
    } else if (tab === "tree") {
        const treeApi = await renderTreeSection(projectId, targetId, target.base_url, refreshJobs);
        treeRefresh = treeApi.refresh;
        app.appendChild(treeApi.element);
    } else {
        renderResultsFilterUI();
        const sortHeaders = [];
        const sortHeader = (label, column) => {
            const th = buildSortHeader(label, column, () => resultsSort, (next) => {
                resultsSort = next;
                resultsViewMemo.sort = next;
                savePref(resultsViewKey, resultsViewMemo);
                sortHeaders.forEach((header) => header.repaintSort());
                renderResultsTree();
            });
            sortHeaders.push(th);
            return th;
        };
        app.appendChild(h("section", {}, [
            filterBarContainer,
            h("table", { class: "results-table" }, [
                h("thead", {}, [h("tr", {}, [
                    sortHeader("Status", "status"), sortHeader("Size", "size"), h("th", { text: "" }),
                    h("th", { text: "Path" }), h("th", { text: "Redirect" }),
                ])]),
                resultsBody,
            ]),
        ]));
    }

    // Parallel, not sequential -- independent backend fetches. Real,
    // reported bug this fixes: every tab switch used to await all of these
    // one after another before render() ever revealed the rebuilt page (see
    // render()'s own visibility-hidden comment), so the visible "flicker" on
    // each switch was really the sum of every one of these round-trips, not
    // just one.
    // One synchronous render of the Results table, here, before render()
    // swaps this page in -- and not once per load. Rendering an 8k-row table
    // several times over (once per loader, plus a deferred frame) was the
    // whole cost of a tab switch. The same pass also leaves the rows in place
    // for render()'s scroll restore, which runs right after this await.
    const initialLoads = [refreshJobs(), loadResults(true)];
    if (tab === "results") {
        initialLoads.push(loadHideRules());
        markResultsSeenOnLeave();
        initialLoads.push(loadTreeNodes(true));
    }
    await Promise.all(initialLoads);
    if (tab === "results") {
        renderResultsFilterUI(); // chips for the rules that just loaded
        renderResultsTree();
    }

    currentStream = new EventSource("/api/stream");
    currentStream.onmessage = () => {}; // named events only, default handler unused
    for (const name of ["job.queued", "job.started", "job.completed", "job.failed", "job.stopped", "job.paused"]) {
        currentStream.addEventListener(name, (evt) => {
            const data = JSON.parse(evt.data);
            if (data.job && data.job.target_id === targetId) {
                knownJobIds.add(data.job.id);
                // A new segment (or none at all) from here on: the previous live position no longer applies.
                liveJobProgress.delete(data.job.id);
                refreshJobs();
                // TREE's own fuzz-history-per-node comes from a full node
                // refetch, not from this stream directly -- without this a
                // job started from TREE wouldn't show as running there
                // until the pentester left and came back to the tab.
                if (treeRefresh) treeRefresh();
            }
        });
    }
    currentStream.addEventListener("job.result", (evt) => {
        // Deliberately not refreshJobs() here either (see job.progress
        // below): this can fire several times a second with 2+ jobs
        // active, and a full jobsSection.innerHTML rebuild on every single
        // one was tearing down and recreating every row -- which reset
        // Progress back to its last REST-fetched (checkpoint-only, no live
        // data) value each time, producing a visible 100% -> 0% -> 100%
        // flicker.
        // Just bump this one row's Results cell.
        const data = JSON.parse(evt.data);
        if (!knownJobIds.has(data.job_id)) return;
        addResults(data.results, true);
        const row = jobsSection.querySelector(`tr[data-job-row="${data.job_id}"]`);
        const cell = row && row.children[5]; // Status(0), info(1), actions(2), Path(3), Progress(4), Results(5)
        if (cell) {
            const link = cell.querySelector(".results-count-link");
            const newCount = (Number((link || cell).textContent) || 0) + data.results.length;
            if (link) {
                link.textContent = String(newCount);
            } else {
                // Was a plain "0" (no button, nothing to go to yet) -- the first
                // live result upgrades it to the clickable count.
                const job = allJobs.find((j) => j.id === data.job_id);
                cell.innerHTML = "";
                cell.appendChild(h("button", {
                    type: "button", class: "results-count-link", text: String(newCount), title: "Go to Results",
                    onclick: () => goToResultsAndReveal(projectId, targetId, job ? jobFuzzedPath(job) : ""),
                }));
            }
        }
    });
    currentStream.addEventListener("job.progress", (evt) => {
        // Deliberately not refreshJobs() here -- that rebuilds the whole
        // table, and this event can fire several times a second while a
        // job is running. Just update this row's own live cells directly.
        const data = JSON.parse(evt.data);
        liveJobProgress.set(data.job_id, data);
        const row = jobsSection.querySelector(`tr[data-job-row="${data.job_id}"]`);
        const progressCell = row && row.children[4]; // Status(0), info(1), actions(2), Path(3), Progress(4)
        if (progressCell) {
            renderProgressCell(progressCell, { pct: `${data.overall_percent}%`, detail: ` (${data.overall_done}/${data.overall_total})` });
        }
        // Found by their own data attribute, not a column index -- unlike
        // Progress/Results above (unchanged positions, safe to keep as an
        // index), these two are genuinely NEW columns added in the same
        // change that introduced this data-attribute lookup, so there was
        // no reason to repeat the earlier index-based bug class here too.
        const rateCell = jobsSection.querySelector(`td[data-rate-cell="${data.job_id}"]`);
        if (rateCell) rateCell.textContent = `${data.rate}/s`;
        const errorsCell = jobsSection.querySelector(`td[data-errors-cell="${data.job_id}"]`);
        if (errorsCell) errorsCell.textContent = String(data.errors);
    });

    // Fallback for results: the live job.result stream is parsed from
    // dirsearch's stdout, which can in principle build up a backlog under
    // sustained output, while dirsearch's own on-disk JSON report is
    // written incrementally per-result and never lags -- loadResults() reads
    // that file. Re-polling it periodically while a job is active means
    // results always catch up close to real time even if the SSE stream
    // itself is behind.
    currentResultsPoll = setInterval(() => {
        if (hasActiveJobs) loadResults();
    }, 3000);

    // Ticks the JOBS table's "Elapsed" cell live, once a second, for any
    // QUEUED/RUNNING job -- just that one cell's text, not a full
    // refreshJobs() rebuild (same reasoning as the job.result/job.progress
    // SSE handlers below: a full rebuild every second would be wasteful and
    // would fight with in-progress interaction). A no-op when the JOBS tab
    // isn't the one mounted (the querySelector below just finds nothing).
    currentJobsTicker = setInterval(() => {
        for (const job of allJobs) {
            if (!ACTIVE_JOB_STATUSES.has(job.status) || job.status === "PAUSED") continue;
            const cell = jobsSection.querySelector(`td[data-elapsed-cell="${job.id}"]`);
            if (cell) cell.textContent = formatElapsed(computeElapsedMs(job));
        }
    }, 1000);
}

// ---- FUZZ TREE ------------------------------------------------------------
//
// Distinct from Results: never auto-populated from a fuzz -- only
// "Add path" here or "Add to tree" from a Results row create a node.
// Hierarchy is derived purely from path segments (the same
// normalizeKey/parentKeyOf helpers Results uses for its own grouping), not
// stored explicitly, since a node's path IS its position in the tree.

async function renderTreeSection(projectId, targetId, baseUrl, onJobLaunched) {
    const treeUrl = `/api/projects/${projectId}/targets/${targetId}/tree`;
    const body = h("tbody", {});
    const collapsedRouteKey = `tree/${projectId}/${targetId}`; // keyed by normalized node path
    const collapsedParents = getCollapsedSet(collapsedRouteKey);
    let openHistoryPath = null; // node path whose fuzz-history panel is open, if any
    let nodes = [];
    const fuzzLauncher = createInlineFuzzLauncherManager(projectId, targetId, renderRows, onJobLaunched);

    // ---- TREE filters: free-text search + "Interesting"/"Fuzzed" toggles ----
    let treeSearchQuery = "";
    let showInterestingOnly = false;
    let showFuzzedOnlyTree = false;
    let treeSort = null; // { column: "status" | "size", dir: -1 | 1 } or null = original order
    function passesTreeFilters(n) {
        if (treeSearchQuery && !n.path.toLowerCase().includes(treeSearchQuery)) return false;
        if (showInterestingOnly && !n.interesting) return false;
        if (showFuzzedOnlyTree && !(n.fuzz_history && n.fuzz_history.length)) return false;
        return true;
    }

    // Same scroll-position-across-a-filter-cycle memory as Results -- see
    // withResultsFilterScrollMemory's own comment for the full reasoning.
    let treePreFilterScrollTop = null;
    function treeFiltersActive() {
        return !!treeSearchQuery || showInterestingOnly || showFuzzedOnlyTree;
    }
    function withTreeFilterScrollMemory(mutate) {
        const wasActive = treeFiltersActive();
        if (!wasActive) treePreFilterScrollTop = scrollArea.scrollTop;
        mutate();
        if (wasActive && !treeFiltersActive() && treePreFilterScrollTop !== null) {
            const restore = treePreFilterScrollTop;
            treePreFilterScrollTop = null;
            requestAnimationFrame(() => { scrollArea.scrollTop = restore; });
        }
    }

    function onDocumentClickCloseTreeHistory(e) {
        if (!document.body.contains(body)) {
            document.removeEventListener("click", onDocumentClickCloseTreeHistory);
            return;
        }
        if (openHistoryPath === null) return;
        if (e.target.closest(".fuzz-history-toggle") || e.target.closest(".fuzz-history-row")) return;
        openHistoryPath = null;
        renderRows();
    }
    document.addEventListener("click", onDocumentClickCloseTreeHistory);

    async function refresh() {
        nodes = await api(treeUrl);
        renderRows();
    }

    // A synthetic node (an implied ancestor segment -- see
    // buildPathHierarchy() -- never itself explicitly added to the tree)
    // has no real id to PATCH/DELETE against. Interacting with one (marking
    // it interesting, writing a note) implicitly adds it first -- the same
    // "Add path" the pentester could've done by hand, just triggered by
    // that first edit instead.
    async function ensureRealNode(node) {
        if (!node.synthetic) return node;
        const real = await api(treeUrl, { method: "POST", body: JSON.stringify({ path: node.path }) });
        node.id = real.id;
        node.synthetic = false;
        return node;
    }

    function buildNodeRow(node, depth, childCount, parentPath, connector) {
        const ownKey = normalizeKey(node.path);
        // computeDisplaySegment -- see buildResultRow's own identical
        // comment (same rules, same helper, both tables): no leading "/",
        // a trailing one only when this node is itself a directory.
        const isDirectory = childCount > 0 || node.path.endsWith("/");
        const displayPath = computeDisplaySegment(node.path, parentPath, isDirectory);
        const history = node.fuzz_history || [];

        // Same two-flex-sibling layout as Results' own buildResultRow (see
        // its comment for the full story): a long path wrapping onto a 2nd
        // line now stays indented under its own content, never cutting back
        // across the connector/tree-lines of the rows below it.
        const pathCell = h("td", { class: "tree-path-cell" });
        const pathCellInner = h("div", { class: "tree-path-cell-inner" });
        pathCell.appendChild(pathCellInner);
        const pathPrefix = h("span", { class: "tree-path-prefix" });
        pathCellInner.appendChild(pathPrefix);
        appendConnectorUnits(pathPrefix, connector);
        if (childCount > 0) {
            const collapsed = collapsedParents.has(ownKey);
            const arrow = h("button", {
                type: "button", class: "result-expand", title: "Expand/collapse", text: collapsed ? "▸" : "▾",
            });
            arrow.addEventListener("click", (e) => {
                e.stopPropagation();
                toggleCollapsed(collapsedRouteKey, ownKey);
                renderRows();
            });
            placeExpandArrow(pathPrefix, arrow);
        }
        const pathContent = h("span", { class: "tree-path-content" });
        pathCellInner.appendChild(pathContent);

        // Star + fuzz icon: their own column (not indented inline before
        // the path text) -- explicit request, reversing an earlier
        // decision that kept them inline specifically so a child row's
        // icons would shift right along with its own indentation. Same
        // fixed-column treatment Results already uses for its own
        // fuzz/Add-to-TREE icons.
        const interestingBtn = h("button", {
            type: "button", class: `icon-btn tree-row-prefix-btn${node.interesting ? " active" : ""}`,
            title: "Mark interesting",
        });
        interestingBtn.innerHTML = node.interesting ? STAR_FILLED_ICON_SVG : STAR_OUTLINE_ICON_SVG;
        interestingBtn.addEventListener("click", async (e) => {
            e.stopPropagation();
            try {
                const real = await ensureRealNode(node);
                await api(`${treeUrl}/${real.id}`, {
                    method: "PATCH", body: JSON.stringify({ interesting: !node.interesting }),
                });
                await refresh();
            } catch (err) {
                alert(`Could not update: ${err.message}`);
            }
        });
        const treeFuzzOpen = fuzzLauncher.isOpen(node.path);
        const fuzzBtn = h("button", {
            type: "button", class: `icon-btn tree-row-prefix-btn${treeFuzzOpen ? " fuzz-active" : ""}`,
            title: "Fuzz this path",
        });
        fuzzBtn.innerHTML = treeFuzzOpen ? LIGHTNING_FILLED_ICON_SVG : LIGHTNING_OUTLINE_ICON_SVG;
        fuzzBtn.addEventListener("click", (e) => {
            e.stopPropagation();
            fuzzLauncher.toggle(node.path);
        });
        const actionsCell = h("td", { class: "tree-actions-cell" }, [interestingBtn, fuzzBtn]);

        // Clickable, same as a Results row's path -- opens it in the
        // configured browser, resolved against the target's base_url since
        // a TREE node only ever stores a relative path.
        pathContent.appendChild(buildClickablePath(node.path, baseUrl, displayPath));

        const sizeCell = h("td", { text: (node.status && node.status.size) || "" });

        // "Fuzzed (wordlist + extensions)" tag -- itself the toggle for the
        // compact history table below -- then a directly-editable note
        // right in the row, no dialog, saved on blur.
        const fuzzedTag = formatFuzzedTag(history);
        const noteInput = h("textarea", { rows: "1", class: "tree-note-input", placeholder: "Add a note…" });
        noteInput.value = node.note || "";
        function autoGrowNote() {
            noteInput.style.height = "auto";
            noteInput.style.height = `${noteInput.scrollHeight}px`;
        }
        requestAnimationFrame(autoGrowNote); // size correctly for a pre-filled note once actually attached to the DOM
        noteInput.addEventListener("input", autoGrowNote);
        noteInput.addEventListener("click", (e) => e.stopPropagation());
        noteInput.addEventListener("blur", async () => {
            if (noteInput.value === (node.note || "")) return;
            try {
                const real = await ensureRealNode(node);
                await api(`${treeUrl}/${real.id}`, { method: "PATCH", body: JSON.stringify({ note: noteInput.value }) });
                node.note = noteInput.value; // keep in sync without a full refresh (avoids dropping focus elsewhere)
            } catch (err) {
                alert(`Could not save note: ${err.message}`);
            }
        });
        // The flex row lives on an inner div, not the <td> itself -- see
        // .tree-note-cell-inner in styles.css for why.
        const noteCell = h("td", {}, [
            h("div", { class: "tree-note-cell-inner" }, [
                fuzzedTag ? buildFuzzedTagButton(fuzzedTag, openHistoryPath === node.path, () => {
                    openHistoryPath = openHistoryPath === node.path ? null : node.path;
                    renderRows();
                }) : null,
                noteInput,
            ]),
        ]);

        // Styled like the Running/Jobs delete button (red), fully
        // right-aligned in its own cell. The root is never removable at
        // all (backend also enforces this) -- explicit request: "que en
        // el tree salga la raiz '/' por defecto y no se pueda borrar".
        //
        // A SYNTHETIC node (never itself explicitly added -- just implied
        // by a deeper real path, e.g. "/path1" when only
        // "/path1/path2/test" was ever added) still gets a delete button
        // WHEN it has children -- explicit follow-up report: this used to
        // be the one remaining way a manually-added path's parent stayed
        // undeletable even after delete_node() itself started cascading,
        // since a synthetic node has no real id to call that with at all.
        // Goes through the by-path/subtree endpoint instead, which
        // cascades by PATH rather than by id.
        let deleteBtn = null;
        if (node.path !== "/" && (!node.synthetic || childCount > 0)) {
            deleteBtn = h("button", { type: "button", class: "job-delete-btn", title: "Remove from tree" });
            deleteBtn.innerHTML = TRASH_ICON_SVG;
            deleteBtn.addEventListener("click", async (e) => {
                e.stopPropagation();
                // Deleting a parent now cascades to any real children
                // already in the tree under it too (backend:
                // tree_service.delete_node/.delete_subtree) -- explicit
                // request: a manually-added parent path used to be
                // effectively undeletable, since a real descendant's own
                // key kept implying the parent still existed, so it just
                // reappeared as a synthetic placeholder right after.
                // childCount > 0 doesn't guarantee a REAL child gets
                // cascaded (it could be entirely synthetic intermediate
                // segments), but it's the cheap, always-available signal
                // this row already has -- worth the warning either way.
                const message = childCount > 0
                    ? `Remove ${node.path} from the tree? Any children already in the tree under it will be removed too. This does not delete any fuzz jobs or results.`
                    : `Remove ${node.path} from the tree? This does not delete any fuzz jobs or results.`;
                if (!confirm(message)) return;
                try {
                    if (node.synthetic) {
                        await api(`${treeUrl}/by-path/subtree?path=${encodeURIComponent(node.path)}`, { method: "DELETE" });
                    } else {
                        await api(`${treeUrl}/${node.id}`, { method: "DELETE" });
                    }
                    await refresh();
                } catch (err) {
                    alert(`Could not remove: ${err.message}`);
                }
            });
        }

        const status = node.status;
        const statusCell = h("td", { class: "tree-status-cell" }, [
            status
                ? h("span", { class: statusClass(status.status), text: String(status.status) })
                : h("span", { class: "hint tree-status-empty", text: "—" }),
        ]);

        const rows = [h("tr", {}, [
            statusCell,
            sizeCell,
            actionsCell,
            pathCell,
            noteCell,
            h("td", { class: "tree-delete-cell" }, [deleteBtn]),
        ])];
        // The exact same inline "Fuzz this path" launcher Results uses --
        // not a separate combined detail drawer.
        if (fuzzLauncher.isOpen(node.path)) rows.push(buildInlineFuzzLauncherRow(6, fuzzLauncher.get(node.path)));
        if (openHistoryPath === node.path) {
            rows.push(buildFuzzHistoryRow(6, history, () => goToResultsAndReveal(projectId, targetId, node.path)));
        }
        return rows;
    }

    // An implied ancestor segment (e.g. fuzzing straight at /a/b/c, never
    // independently adding /a or /a/b) that was never itself explicitly
    // added to the tree -- id null until ensureRealNode() promotes it.
    function makeSyntheticTreeNode(path) {
        return { id: null, path, interesting: false, note: "", status: null, fuzz_history: [], synthetic: true };
    }

    function appendNodeRows(hierarchy, wrapper, depth, parentPath, prefix, isLast) {
        const children = hierarchy.childrenOf.get(wrapper.key) || [];
        // Every distinct node at this position gets its own row (2026-09-25
        // -- see buildPathHierarchy's own comment; same fix as Results',
        // for the same "/admin" + "/admin/" style case) -- only the LAST
        // one carries the expand arrow/child count.
        wrapper.items.forEach((item, i) => {
            const isLastItem = i === wrapper.items.length - 1;
            const connector = treeConnectorFor(depth, prefix, isLastItem ? isLast : false);
            for (const row of buildNodeRow(item, depth, isLastItem ? children.length : 0, parentPath, connector)) {
                body.appendChild(row);
            }
        });
        if (children.length && !collapsedParents.has(wrapper.key)) {
            const childPrefix = treeChildPrefixFor(depth, prefix, isLast);
            children.forEach((child, i) => {
                appendNodeRows(hierarchy, child, depth + 1, wrapper.path, childPrefix, i === children.length - 1);
            });
        }
    }

    function renderRows() {
        body.innerHTML = "";
        if (!nodes.length) {
            body.appendChild(h("tr", {}, [h("td", { colspan: "6", class: "empty", text: "No paths in the tree yet." })]));
            return;
        }

        // Same approach as Results: filter the flat list first, then group
        // only the visible ones -- a filtered-out parent's still-visible
        // children just show up as top-level instead of disappearing too.
        const visibleNodes = nodes.filter(passesTreeFilters);
        const hierarchy = buildPathHierarchy(visibleNodes, makeSyntheticTreeNode, treeSort);
        lastTreeHierarchy = hierarchy;

        hierarchy.topLevel.forEach((top, i) => {
            appendNodeRows(hierarchy, top, 0, null, "", i === hierarchy.topLevel.length - 1);
        });

        if (!hierarchy.topLevel.length) {
            body.appendChild(h("tr", {}, [h("td", { colspan: "6", class: "empty", text: "No paths match your filters." })]));
        }
    }

    // A textarea, not an input: grows with what's typed -- wider isn't
    // possible for a flex-filled field, so it wraps and grows downward
    // instead, keeping the whole path visible even if it's extremely long.
    // "+ Add path" stays pinned to the row's right edge regardless of height
    // (the form row uses align-items: flex-start).
    const pathInput = h("textarea", { rows: "1", class: "tree-path-input", placeholder: "/path (e.g. /api/internal)" });
    function autoGrowPathInput() {
        pathInput.style.height = "auto";
        pathInput.style.height = `${pathInput.scrollHeight}px`;
    }
    pathInput.addEventListener("input", autoGrowPathInput);
    pathInput.addEventListener("keydown", (e) => {
        if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            addForm.requestSubmit();
        }
    });
    const addForm = h("form", { class: "inline-form tree-add-form" }, [
        pathInput,
        h("button", { class: "primary", type: "submit", text: "+ Add path" }),
    ]);
    addForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        const path = pathInput.value.trim();
        if (!path) return;
        try {
            await api(treeUrl, { method: "POST", body: JSON.stringify({ path }) });
            pathInput.value = "";
            pathInput.style.height = "";
            await refresh();
        } catch (err) {
            alert(`Could not add path: ${err.message}`);
        }
    });

    // ---- TREE filter bar: search + a "Filters ▾" dropdown holding the
    // Interesting/Fuzzed toggles (kept out of the main row -- there are
    // only two of them, not worth a chip each taking up space permanently). ----
    const { element: treeSearchInputEl, input: treeSearchInput } = buildSearchInput({ placeholder: "Search path…" });
    treeSearchInput.addEventListener("input", () => {
        withTreeFilterScrollMemory(() => {
            treeSearchQuery = treeSearchInput.value.trim().toLowerCase();
            renderRows();
        });
    });

    const filtersToggleBtn = h("button", { type: "button", class: "filter-chip", text: "Filters ▾" });
    // Same active/count treatment as "Hide rules ▾" (Results has its own
    // copy of this same pattern) -- refreshed on each toggle below rather
    // than on a full rebuild, since these two chips update their own class
    // directly instead of re-rendering the whole filter bar.
    function refreshFiltersToggleBtn() {
        const count = (showInterestingOnly ? 1 : 0) + (showFuzzedOnlyTree ? 1 : 0);
        filtersToggleBtn.classList.toggle("active", count > 0);
        filtersToggleBtn.textContent = `Filters ▾${count ? ` (${count})` : ""}`;
    }
    refreshFiltersToggleBtn();
    const filtersPopup = h("div", { class: "filters-popup", hidden: "hidden" });
    const interestingChip = buildIconTextButton("button", STAR_FILLED_ICON_SVG, "Interesting", { type: "button", class: "filter-chip" });
    interestingChip.addEventListener("click", () => {
        withTreeFilterScrollMemory(() => {
            showInterestingOnly = !showInterestingOnly;
            interestingChip.classList.toggle("active", showInterestingOnly);
            refreshFiltersToggleBtn();
            renderRows();
        });
    });
    const fuzzedChip = h("button", { type: "button", class: "filter-chip", text: "Fuzzed" });
    fuzzedChip.addEventListener("click", () => {
        withTreeFilterScrollMemory(() => {
            showFuzzedOnlyTree = !showFuzzedOnlyTree;
            fuzzedChip.classList.toggle("active", showFuzzedOnlyTree);
            refreshFiltersToggleBtn();
            renderRows();
        });
    });
    filtersPopup.appendChild(interestingChip);
    filtersPopup.appendChild(fuzzedChip);
    filtersToggleBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        filtersPopup.hidden = !filtersPopup.hidden;
        if (!filtersPopup.hidden && treeView) treeView.popup.hidden = true;
    });
    function onDocumentClickCloseTreeFilters(e) {
        if (!document.body.contains(filtersPopup)) {
            document.removeEventListener("click", onDocumentClickCloseTreeFilters);
            return;
        }
        if (!filtersPopup.hidden && !filtersPopup.contains(e.target) && e.target !== filtersToggleBtn) {
            filtersPopup.hidden = true;
        }
    }
    document.addEventListener("click", onDocumentClickCloseTreeFilters);
    const filtersDropdown = h("div", { class: "filters-dropdown" }, [filtersToggleBtn, filtersPopup]);

    // "View ▾" (same as Results): expand or collapse every group of the tree at once.
    let lastTreeHierarchy = null;
    const treeView = buildViewDropdown({
        isOpen: false,
        onToggle: (open) => {
            treeView.popup.hidden = !open;
            if (open) filtersPopup.hidden = true;
        },
        onExpandAll: () => { expandAllGroups(collapsedRouteKey); renderRows(); },
        onCollapseAll: () => { collapseAllGroups(collapsedRouteKey, lastTreeHierarchy); renderRows(); },
    });
    function onDocumentClickCloseTreeView(e) {
        if (!document.body.contains(treeView.element)) {
            document.removeEventListener("click", onDocumentClickCloseTreeView);
            return;
        }
        if (!treeView.element.contains(e.target)) treeView.popup.hidden = true;
    }
    document.addEventListener("click", onDocumentClickCloseTreeView);

    const filterBar = h("div", { class: "filter-bar" }, [treeSearchInputEl, filtersDropdown, treeView.element]);
    // Add path + search/filters on the same row (wraps to a second line on
    // a narrow window rather than overflowing).
    const toolbar = h("div", { class: "tree-toolbar tree-toolbar-sticky" }, [addForm, filterBar]);

    const sortHeaders = [];
    const sortHeader = (label, column) => {
        const th = buildSortHeader(label, column, () => treeSort, (next) => {
            treeSort = next;
            sortHeaders.forEach((header) => header.repaintSort());
            renderRows();
        });
        sortHeaders.push(th);
        return th;
    };
    const section = h("section", {}, [
        toolbar,
        h("table", { class: "tree-table" }, [
            h("thead", {}, [h("tr", {}, [
                sortHeader("Status", "status"), sortHeader("Size", "size"), h("th", { text: "" }), h("th", { text: "Path" }),
                h("th", { text: "Note" }), h("th", { text: "" }),
            ])]),
            body,
        ]),
    ]);

    await refresh();
    return { element: section, refresh };
}

// ---- New Fuzz form ------------------------------------------------------

async function fetchWordlistTreeForNewFuzz() {
    try {
        return await api("/api/wordlists");
    } catch (e) {
        return { type: "dir", name: "wordlists", children: [] }; // missing/unreadable -- picker just starts empty
    }
}
async function fetchConcurrencyForNewFuzz(projectId, targetId) {
    try {
        return (await api(`/api/projects/${projectId}/targets/${targetId}/concurrency`)).max_concurrent_jobs;
    } catch (e) {
        return 2; // fall back to the default shown below
    }
}
// The extensions dirsearch uses when a fuzz has none: the list set in Settings, dirsearch's own when
// nothing is set, none when "use no extensions" is chosen.
function effectiveDefaultExtensions(settings) {
    const value = settings.configured_value === null ? settings.dirsearch_default : settings.configured_value;
    return String(value || "").split(",").map((s) => s.trim()).filter(Boolean);
}
// ---- Fuzz position in the New Fuzz path ---------------------------------
//
// Typing the fuzz word (FUZZ by default, changeable in Settings) inside the path says where the wordlist
// goes: "/api/FUZZ/users" requests /api/<word>/users. The word is painted as a tag in the field itself, and
// Backspace / Delete next to it remove the whole tag instead of one letter.

let fuzzKeyword = "FUZZ";

async function fetchFuzzKeyword() {
    try {
        fuzzKeyword = (await api("/api/settings/fuzz-keyword")).keyword || fuzzKeyword;
    } catch (e) { /* keeps the last known word */ }
    return fuzzKeyword;
}

// "/a/FUZZ/b" -> [{text:"/a/",tag:false},{text:"FUZZ",tag:true},{text:"/b",tag:false}]
function splitAroundKeyword(text, keyword) {
    const parts = [];
    let rest = text;
    while (keyword) {
        const at = rest.indexOf(keyword);
        if (at === -1) break;
        if (at) parts.push({ text: rest.slice(0, at), tag: false });
        parts.push({ text: keyword, tag: true });
        rest = rest.slice(at + keyword.length);
    }
    if (rest) parts.push({ text: rest, tag: false });
    return parts;
}

// Text with the fuzz word painted as a tag (job rows): `keyword` is the word that job was created with.
function buildFuzzPathText(path, keyword) {
    const nodes = splitAroundKeyword(path, keyword).map((part) => (
        part.tag ? h("span", { class: "fuzz-tag", text: part.text }) : document.createTextNode(part.text)
    ));
    return h("span", { class: "fuzz-path-text" }, nodes);
}

// A one-line text field (a contenteditable div, so a part of the text can be bold and blue) that acts like the
// old path input: `.value`, `.focus()` and "input" events work the same.
function buildFuzzPathField({ placeholder, value, getKeyword, onEnter }) {
    const field = h("div", {
        class: "fuzz-path-field", spellcheck: "false", role: "textbox", "aria-label": "Path", "data-placeholder": placeholder,
    });
    field.contentEditable = "plaintext-only";
    if (field.contentEditable !== "plaintext-only") field.contentEditable = "true"; // WebKitGTK without it

    function wanted() { return splitAroundKeyword(field.textContent, getKeyword()); }
    function actual() {
        const keyword = getKeyword();
        const parts = [];
        for (const node of field.childNodes) {
            const styled = node.nodeType === 1 && node.classList.contains("fuzz-tag");
            const tag = styled && node.textContent === keyword;
            const text = node.textContent;
            if (!text) continue;
            if (styled && !tag) parts.push({ text, tag: false, stray: true }); // typed over the tag: still wearing its style
            else if (!tag && parts.length && !parts[parts.length - 1].tag && !parts[parts.length - 1].stray) parts[parts.length - 1].text += text;
            else parts.push({ text, tag });
        }
        return parts;
    }
    const signature = (parts) => parts.map((p) => (p.tag ? "T:" : p.stray ? "X:" : "S:") + p.text).join("|");

    function render(text) {
        const keyword = getKeyword();
        field.replaceChildren(...splitAroundKeyword(text, keyword).map((part) => (
            part.tag ? h("span", { class: "fuzz-tag", text: part.text }) : document.createTextNode(part.text)
        )));
    }
    function caretOffset() {
        const selection = window.getSelection();
        if (!selection.rangeCount || !field.contains(selection.anchorNode)) return null;
        const range = document.createRange();
        range.selectNodeContents(field);
        range.setEnd(selection.anchorNode, selection.anchorOffset);
        return range.toString().length;
    }
    function setCaret(offset) {
        const selection = window.getSelection();
        const range = document.createRange();
        const walker = document.createTreeWalker(field, NodeFilter.SHOW_TEXT);
        let passed = 0;
        let last = null;
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
            last = node;
            if (offset < passed + node.length) {
                range.setStart(node, offset - passed);
                range.collapse(true);
                selection.removeAllRanges();
                selection.addRange(range);
                return;
            }
            passed += node.length;
        }
        if (last) range.setStart(last, last.length);
        else range.setStart(field, 0);
        range.collapse(true);
        selection.removeAllRanges();
        selection.addRange(range);
    }
    // The tag a Backspace (backward) / Delete (forward) with the caret where it is would touch, if any.
    function tagNextToCaret(backward) {
        const selection = window.getSelection();
        if (!selection.rangeCount || !selection.isCollapsed || !field.contains(selection.anchorNode)) return null;
        const node = selection.anchorNode;
        const offset = selection.anchorOffset;
        const isTag = (n) => n && n.nodeType === 1 && n.classList.contains("fuzz-tag");
        if (node === field) return [field.childNodes[backward ? offset - 1 : offset]].find(isTag) || null;
        const owner = isTag(node.parentElement) && node.parentElement !== field ? node.parentElement : null;
        if (owner) {
            // Inside the tag's own text: the tag is touched unless the caret is at the far edge it moves away from.
            if (backward ? offset > 0 : offset < node.length) return owner;
            return [backward ? owner.previousSibling : owner.nextSibling].find(isTag) || null;
        }
        if (node.nodeType !== 3) return null;
        if (backward && offset === 0) return [node.previousSibling].find(isTag) || null;
        if (!backward && offset === node.length) return [node.nextSibling].find(isTag) || null;
        return null;
    }

    field.addEventListener("input", () => {
        if (!field.textContent) { field.replaceChildren(); return; }
        if (signature(actual()) === signature(wanted())) return;
        const caret = caretOffset();
        render(field.textContent);
        if (caret !== null) setCaret(caret);
    });
    field.addEventListener("keydown", (event) => {
        if (event.key === "Enter") {
            event.preventDefault();
            onEnter();
            return;
        }
        if ((event.key !== "Backspace" && event.key !== "Delete") || event.ctrlKey || event.metaKey || event.altKey) return;
        const tag = tagNextToCaret(event.key === "Backspace");
        if (!tag) return;
        event.preventDefault();
        const before = document.createRange();
        before.selectNodeContents(field);
        before.setEndBefore(tag);
        const start = before.toString().length;
        tag.remove();
        field.normalize();
        setCaret(start);
        field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    // Pasted text goes in as plain text on one line.
    field.addEventListener("paste", (event) => {
        event.preventDefault();
        const text = (event.clipboardData || window.clipboardData).getData("text").replace(/[\r\n]+/g, "");
        document.execCommand("insertText", false, text);
    });
    field.addEventListener("drop", (event) => event.preventDefault());

    Object.defineProperty(field, "value", {
        get: () => field.textContent,
        set: (text) => render(String(text)),
    });
    render(value);
    // The word changed in Settings: repaint what is already typed.
    field.refreshKeyword = () => render(field.textContent);
    return field;
}

async function fetchDefaultExtensionsForNewFuzz() {
    try {
        return effectiveDefaultExtensions(await api("/api/settings/default-extensions-fallback"));
    } catch (e) {
        return []; // no hint shown
    }
}
async function fetchDefaultHeadersForNewFuzz() {
    try {
        return (await api("/api/dirsearch-default-headers")).headers;
    } catch (e) {
        return []; // the row just lists nothing
    }
}
async function fetchFuzzDefaultsForNewFuzz(projectId, targetId) {
    try {
        return await api(`/api/projects/${projectId}/targets/${targetId}/fuzz-defaults`);
    } catch (e) {
        return {}; // starts blank -- this target's own hardcoded defaults still apply
    }
}

async function buildNewFuzzForm(projectId, targetId, onSubmitted) {
    // Parallel, not sequential -- three independent fetches (real, reported
    // flicker/lag on every tab switch this used to contribute to, see
    // renderWorkspace's own comment above its initialLoads Promise.all).
    // Whatever was last configured (never launched) for THIS target --
    // pre-fills every field below. {} (nothing saved yet, a brand new
    // target) means "use this form's own hardcoded defaults untouched";
    // any saved data is a full snapshot of every field from the last save
    // (see saveFuzzDefaults below), never a partial/merged one, so there's
    // no per-field ambiguity about what "not present" would mean. Explicit
    // request, 2026-09-23: configuring the form (without ever launching a
    // fuzz) should still be remembered, and both the main New Fuzz section
    // AND every inline "Fuzz this path" launcher from Results/TREE share
    // this same function, so fixing it here covers both for free.
    const [, wordlistTree, loadedConcurrency, fuzzDefaults, dirsearchDefaultHeaders, defaultExtensions] = await Promise.all([
        fetchFuzzKeyword(),
        fetchWordlistTreeForNewFuzz(),
        fetchConcurrencyForNewFuzz(projectId, targetId),
        fetchFuzzDefaultsForNewFuzz(projectId, targetId),
        fetchDefaultHeadersForNewFuzz(),
        fetchDefaultExtensionsForNewFuzz(),
    ]);
    // `let`, NOT part of the const destructuring above: the "Concurrent fuzzes" field below writes
    // the saved value back here after every change. Real, reported bug (2026-11-19): as a const, that
    // write threw "Assignment to constant variable" AFTER the PUT had already succeeded, so the catch
    // right next to it announced "Could not update concurrency" and put the old number back in the
    // field -- for a change the backend had in fact saved.
    let currentConcurrency = loadedConcurrency;
    const hasSavedDefaults = Object.keys(fuzzDefaults).length > 0;

    let submitForm = () => {};
    const pathInput = buildFuzzPathField({
        placeholder: "/path/ (e.g. /api/)", value: "/", getKeyword: () => fuzzKeyword, onEnter: () => submitForm(),
    });
    // With a default extension list in effect (dirsearch's own, or the one from Settings) an empty
    // field does not mean "none": say so, and list them on hover or focus.
    let currentDefaultExtensions = defaultExtensions;
    const extInput = h("input", {
        class: "extensions-input", // wide enough for either placeholder
        value: hasSavedDefaults ? (fuzzDefaults.extensions || []).join(",") : "",
    });
    function applyDefaultExtensions() {
        extInput.placeholder = currentDefaultExtensions.length ? "Default extensions activated" : "Extensions (e.g. php,html)";
    }
    applyDefaultExtensions();
    attachTooltip(
        extInput,
        () => (currentDefaultExtensions.length
            ? {
                heading: `Default extensions: ${currentDefaultExtensions.join(", ")}`,
                body: "While this field is empty, dirsearch uses them. Type your own to replace them, "
                    + "or change the default in Settings → Default extensions.",
            }
            : ""),
        320,
        true,
    );
    // Settings -> Default extensions announces its new value: the field updates at once, not on the next tab switch.
    function onDefaultExtensionsChanged(event) {
        if (!document.body.contains(extInput)) {
            window.removeEventListener("optifuzz:default-extensions", onDefaultExtensionsChanged);
            return;
        }
        currentDefaultExtensions = event.detail;
        applyDefaultExtensions();
    }
    window.addEventListener("optifuzz:default-extensions", onDefaultExtensionsChanged);
    const threadsInput = h("input", {
        type: "number", value: String(hasSavedDefaults ? fuzzDefaults.threads || 5 : 5), min: "1", max: String(MAX_THREADS), style: "width:70px",
    });
    // Too many threads can exhaust the computer's memory: the field says so as soon as the number is too big,
    // and the value is brought back to the maximum when it is left.
    threadsInput.addEventListener("input", () => {
        if (Number(threadsInput.value) > MAX_THREADS) setFieldWarning(threadsInput, `At most ${MAX_THREADS} threads.`);
    });
    threadsInput.addEventListener("change", () => {
        if (Number(threadsInput.value) > MAX_THREADS) threadsInput.value = String(MAX_THREADS);
    });
    const wordlistPicker = buildWordlistPicker(
        wordlistTree,
        hasSavedDefaults && fuzzDefaults.wordlist_files && fuzzDefaults.wordlist_files[0]
            ? fuzzDefaults.wordlist_files[0]
            : null,
    );

    // .checked set as a live DOM PROPERTY below, not via h()'s attrs (which
    // only ever ADDS the "checked" attribute -- setAttribute("checked", "")
    // has no way to represent "absent/false", so a conditional false would
    // have needed skipping the key entirely; a direct property assignment
    // afterward is simpler and unambiguous either way).
    const forceExtCheckbox = h("input", { type: "checkbox" });
    forceExtCheckbox.checked = hasSavedDefaults ? Boolean(fuzzDefaults.force_extensions) : true;
    // What the user chose for -f. While the path has the fuzz word the box is ticked off and greyed out (-f adds
    // ".ext" at the END of each word, which cannot work when the path goes on after it); when the word goes away
    // the box returns to this, so typing and deleting it never switches a setting off behind the user's back.
    let forceExtChoice = forceExtCheckbox.checked;
    let forceExtLocked = false;
    const forceExtLabel = h("label", {
        title: "For each wordlist word with no extension/trailing slash, also tests "
            + "word/ (as a directory) and word.<ext> for every configured extension "
            + "-- not just the bare word.",
    }, [forceExtCheckbox, document.createTextNode("Force extensions (-f)")]);
    const forceExtTitle = forceExtLabel.title;
    function syncForceExt() {
        const wantLocked = Boolean(fuzzKeyword) && pathInput.value.includes(fuzzKeyword);
        if (wantLocked !== forceExtLocked) {
            forceExtLocked = wantLocked;
            forceExtCheckbox.checked = wantLocked ? false : forceExtChoice;
            forceExtCheckbox.disabled = wantLocked;
            forceExtLabel.classList.toggle("disabled", wantLocked);
        }
        forceExtLabel.title = wantLocked ? `Not available while the path has ${fuzzKeyword}.` : forceExtTitle;
    }
    const fuzzPathTitle = () => `Type ${fuzzKeyword} where the wordlist should go, e.g. /api/${fuzzKeyword}/users. Without it, the wordlist is added at the end of the path.`;
    pathInput.title = fuzzPathTitle();
    pathInput.addEventListener("input", syncForceExt);
    function onFuzzKeywordChanged(event) {
        if (!document.body.contains(pathInput)) {
            window.removeEventListener("optifuzz:fuzz-keyword", onFuzzKeywordChanged);
            return;
        }
        fuzzKeyword = event.detail;
        pathInput.title = fuzzPathTitle();
        pathInput.refreshKeyword();
        syncForceExt();
    }
    window.addEventListener("optifuzz:fuzz-keyword", onFuzzKeywordChanged);
    // Purely a saved-output-filename tag -- never touches the actual
    // dirsearch invocation. See api/jobs.py::create_job.
    const authenticatedCheckbox = h("input", { type: "checkbox" });
    authenticatedCheckbox.checked = hasSavedDefaults && Boolean(fuzzDefaults.authenticated);
    const pauseStatusInput = h("input", {
        // 503 added alongside 429 (2026-09-25, explicit request) -- both are
        // a target telling the scanner to back off (429: rate limited, 503:
        // overloaded/unavailable, often the same underlying rate-limit or
        // WAF response in practice), so pausing on either by default is the
        // same "stop before hammering a struggling target" intent 429 alone
        // already had.
        value: hasSavedDefaults ? (fuzzDefaults.pause_on_status || []).join(",") : "429,503", style: "width:90px",
    });
    const headersRows = h("div", { class: "headers-rows" });
    const concurrencyInput = h("input", {
        type: "number", min: "1", max: String(MAX_CONCURRENT_JOBS), value: String(currentConcurrency), style: "width:60px",
    });
    concurrencyInput.addEventListener("input", () => {
        if (Number(concurrencyInput.value) > MAX_CONCURRENT_JOBS) {
            setFieldWarning(concurrencyInput, `At most ${MAX_CONCURRENT_JOBS} jobs can run at once.`);
        }
    });
    concurrencyInput.addEventListener("change", async () => {
        let value = Number(concurrencyInput.value);
        if (!value || value < 1) {
            concurrencyInput.value = String(currentConcurrency);
            return;
        }
        if (value > MAX_CONCURRENT_JOBS) {
            value = MAX_CONCURRENT_JOBS;
            concurrencyInput.value = String(value);
        }
        try {
            const result = await api(`/api/projects/${projectId}/targets/${targetId}/concurrency`, {
                method: "PUT",
                body: JSON.stringify({ max_concurrent_jobs: value }),
            });
            currentConcurrency = result.max_concurrent_jobs;
        } catch (err) {
            alert(`Could not update concurrency: ${err.message}`);
            concurrencyInput.value = String(currentConcurrency);
        }
    });

    // One combined "Name: Value" field per header, not two separate ones --
    // explicit request. Only the text BEFORE the first ":" is ever treated
    // as the name (see the submit handler below) -- a value that itself
    // contains a colon (e.g. "Bearer abc:def") never gets misparsed as a
    // second header.
    function addHeaderRow(combined = "") {
        // A textarea, not an input: a long value (a JWT, a big cookie
        // string) wraps onto new lines below instead of scrolling off to
        // the right where it can't be read. Collapsed to one line with an
        // ellipsis while not focused; expands to show every line, growing
        // downward, while focused -- collapses again on blur (clicking
        // elsewhere, or into another header row).
        const combinedInput = h("textarea", {
            class: "header-combined-input", rows: "1",
            placeholder: "Header name: Header value (e.g. Authorization: Bearer ...)",
        });
        combinedInput.value = combined;

        function autoGrow() {
            combinedInput.style.height = "auto";
            combinedInput.style.height = `${combinedInput.scrollHeight}px`;
        }
        combinedInput.addEventListener("focus", () => {
            combinedInput.classList.add("expanded");
            autoGrow();
        });
        combinedInput.addEventListener("input", () => {
            if (combinedInput.classList.contains("expanded")) autoGrow();
        });
        // A row that is not a header dirsearch can send turns red and says why (like every other field) when
        // it is left, and the fuzz does not start until it is fixed or removed. See parseHeaderText for the
        // rules (a single line, "Name: Value", a valid name, an ASCII value). An empty row is ignored.
        function validateHeader(showWarning) {
            const parsed = parseHeaderText(combinedInput.value);
            if (parsed.empty || !parsed.problem) return true;
            if (showWarning) setFieldWarning(combinedInput, parsed.problem);
            return false;
        }
        combinedInput._validate = () => validateHeader(true);
        combinedInput.addEventListener("blur", () => {
            combinedInput.classList.remove("expanded");
            combinedInput.style.height = "";
            validateHeader(true);
        });

        const row = h("div", { class: "header-row" }, [
            combinedInput,
            h("button", { type: "button", title: "Remove header", text: "×", onclick: () => row.remove() }),
        ]);
        row._combinedInput = combinedInput;
        headersRows.appendChild(row);
        // A row restored with a problem comes back red (without the message, which shows again when it is
        // left or on Fuzz), so it is not mistaken for a header that will be sent.
        if (combined && !validateHeader(false)) {
            combinedInput.classList.add("input-invalid");
            combinedInput.addEventListener("input", () => combinedInput.classList.remove("input-invalid"), { once: true });
        }
    }
    if (hasSavedDefaults) {
        // header_rows keeps every row exactly as typed, the invalid ones too, so a row that is not a valid
        // header yet (a pasted JWT without its "Authorization:") survives a tab switch or a restart (real,
        // reported bug, 2026-12-11). Defaults saved before it existed only have `headers`.
        if (Array.isArray(fuzzDefaults.header_rows)) {
            for (const text of fuzzDefaults.header_rows) addHeaderRow(text);
        } else {
            for (const [name, value] of Object.entries(fuzzDefaults.headers || {})) addHeaderRow(`${name}: ${value || ""}`);
        }
    }

    // A textarea, not an input: grows downward as content wraps or the
    // pentester adds more flags, instead of scrolling off to the right
    // (same auto-grow-height technique as .tree-path-input / .header-value-input).
    const customOptionsInput = h("textarea", {
        rows: "1", class: "custom-options-input", placeholder: "e.g. --max-rate 50 --timeout 10 --proxy 127.0.0.1:8080",
    });
    // .value set as a property, not via h()'s attrs -- a <textarea> has no
    // real `value` ATTRIBUTE (its rendered content comes from a child text
    // node/the `.value` property instead), so setAttribute("value", ...)
    // is silently a no-op for it. Same reasoning addHeaderRow's own
    // combinedInput.value assignment above already relies on.
    if (hasSavedDefaults) customOptionsInput.value = fuzzDefaults.extra_args || "";
    function autoGrowCustomOptions() {
        customOptionsInput.style.height = "auto";
        customOptionsInput.style.height = `${customOptionsInput.scrollHeight}px`;
    }
    customOptionsInput.addEventListener("input", autoGrowCustomOptions);

    // dirsearch adds a few headers of its own to every request, and `-H` can
    // only override them, never remove them -- a server answering over HTTP/2
    // rejects its connection-specific "Keep-Alive", for one. Ticked = sent
    // (dirsearch's own behavior); unticked ones are listed in
    // disabled_default_headers and dropped when the job's dirsearch starts.
    const savedDisabledHeaders = hasSavedDefaults ? fuzzDefaults.disabled_default_headers || [] : [];
    const defaultHeaderBoxes = dirsearchDefaultHeaders.map((header) => {
        const box = h("input", { type: "checkbox" });
        box.checked = !savedDisabledHeaders.includes(header.name);
        return { name: header.name, value: header.value, box };
    });
    function collectDisabledDefaultHeaders() {
        return defaultHeaderBoxes.filter((entry) => !entry.box.checked).map((entry) => entry.name);
    }
    const defaultHeadersSummary = h("summary", { text: "Default headers" });
    function refreshDefaultHeadersSummary() {
        const off = collectDisabledDefaultHeaders().length;
        defaultHeadersSummary.textContent = off ? `Default headers (${off} off)` : "Default headers";
    }
    refreshDefaultHeadersSummary();
    const defaultHeadersGroup = h("details", { class: "default-headers-group" }, [
        defaultHeadersSummary,
        h("div", { class: "hint", text: "Headers dirsearch adds to every request on its own. Untick one to stop sending it (e.g. Keep-Alive, which a server answering over HTTP/2 rejects)." }),
        ...defaultHeaderBoxes.map((entry) => h("label", { class: "checkbox-row" }, [
            entry.box, document.createTextNode(` ${entry.name}: ${entry.value}`),
        ])),
    ]);

    const advanced = h("details", { class: "advanced" }, [
        h("summary", { text: "Advanced options" }),
        h("div", { class: "advanced-body" }, [
            h("div", { class: "advanced-row" }, [
                forceExtLabel,
                h("label", {
                    title: "Tags this fuzz's saved output filename with \"__AUTH\" after the path "
                        + "-- purely a naming convention for telling an authenticated fuzz's report "
                        + "apart when browsing outputs/ directly; never touches the actual request.",
                }, [authenticatedCheckbox, document.createTextNode("Authenticated")]),
            ]),
            h("div", { class: "advanced-row" }, [
                h("label", { text: "Auto-pause on status codes" }),
                pauseStatusInput,
                h("span", {
                    class: "hint",
                    text: "Job pauses as soon as one of these is seen. "
                        + "Resume it manually from Running/Jobs once the target is back up.",
                }),
            ]),
            h("div", { class: "advanced-row" }, [
                h("label", { text: "Concurrent fuzzes" }),
                concurrencyInput,
                h("span", {
                    class: "hint",
                    text: "Applies immediately, only to this target. Other targets keep their own limit.",
                }),
            ]),
            h("div", { class: "headers-group" }, [
                h("div", { class: "hint", text: "Extra headers (-H), one per row" }),
                headersRows,
                h("button", { type: "button", text: "+ Add header", onclick: () => addHeaderRow() }),
            ]),
            h("div", { class: "custom-options-group" }, [
                h("div", { class: "custom-options-label-row" }, [
                    h("label", { text: "Custom options" }),
                    h("button", {
                        type: "button", class: "link-btn view-options-btn", text: "View options",
                        title: "Every option of the dirsearch this app runs",
                        onclick: (e) => { e.preventDefault(); showDirsearchOptions(); },
                    }),
                ]),
                customOptionsInput,
                h("span", {
                    class: "hint",
                    text: "Any other dirsearch flag not covered above, exactly as on the command line. "
                        + "Appended after everything else.",
                }),
            ]),
            defaultHeadersGroup,
        ]),
    ]);

    // Shared between the submit handler and the target-defaults autosave
    // below -- both need the exact same "read every field's current
    // value" snapshot.
    function collectExtensions() {
        return extInput.value.split(",").map((s) => s.trim()).filter(Boolean);
    }
    function collectPauseOnStatus() {
        return pauseStatusInput.value
            .split(",").map((s) => s.trim()).filter(Boolean)
            .map(Number).filter((n) => !Number.isNaN(n));
    }
    // Only the rows that are valid headers: an invalid one must not reach the server, where it would be
    // refused and, in the autosave, make the WHOLE form go unsaved (real, reported bug, 2026-12-11). The
    // Fuzz button checks every row itself and stops on the first invalid one.
    function collectHeaders() {
        const headers = {};
        headersRows.querySelectorAll(".header-row").forEach((row) => {
            const parsed = parseHeaderText(row._combinedInput.value);
            if (!parsed.empty && !parsed.problem) headers[parsed.name] = parsed.value;
        });
        return headers;
    }
    // Every non-empty row as typed, valid or not: what the form shows again next time.
    function collectHeaderRows() {
        return [...headersRows.querySelectorAll(".header-row")]
            .map((row) => row._combinedInput.value)
            .filter((text) => text.trim());
    }

    // Autosaves the form's own current state as this target's fuzz
    // defaults -- explicit request: configuring the form (extensions,
    // wordlist, threads, advanced options, headers, custom options; NOT
    // path, which stays contextual to wherever a fuzz is actually
    // launched from) should be remembered WITHOUT ever needing to launch a
    // fuzz. Debounced so typing doesn't fire a PUT per keystroke; fields
    // that change all-at-once (checkboxes, the wordlist picker, adding/
    // removing a header) save immediately instead (see the listeners
    // below).
    const saveFuzzDefaultsNow = async () => {
        try {
            await api(`/api/projects/${projectId}/targets/${targetId}/fuzz-defaults`, {
                method: "PUT",
                body: JSON.stringify({
                    wordlist_files: wordlistPicker.getValue() ? [wordlistPicker.getValue()] : [],
                    extensions: collectExtensions(),
                    threads: Math.min(Number(threadsInput.value) || 5, MAX_THREADS),
                    force_extensions: forceExtChoice,
                    authenticated: authenticatedCheckbox.checked,
                    pause_on_status: collectPauseOnStatus(),
                    headers: collectHeaders(),
                    header_rows: collectHeaderRows(),
                    extra_args: customOptionsInput.value.trim(),
                    disabled_default_headers: collectDisabledDefaultHeaders(),
                }),
            });
        } catch (e) { /* best-effort -- just won't be remembered this time */ }
    };
    const saveFuzzDefaultsDebounced = debounce(saveFuzzDefaultsNow, 600);
    extInput.addEventListener("input", saveFuzzDefaultsDebounced);
    threadsInput.addEventListener("input", saveFuzzDefaultsDebounced);
    pauseStatusInput.addEventListener("input", saveFuzzDefaultsDebounced);
    customOptionsInput.addEventListener("input", saveFuzzDefaultsDebounced);
    forceExtCheckbox.addEventListener("change", () => {
        forceExtChoice = forceExtCheckbox.checked;
        saveFuzzDefaultsNow();
    });
    authenticatedCheckbox.addEventListener("change", saveFuzzDefaultsNow);
    defaultHeaderBoxes.forEach((entry) => entry.box.addEventListener("change", () => {
        refreshDefaultHeadersSummary();
        saveFuzzDefaultsNow();
    }));
    wordlistPicker.onSelect(saveFuzzDefaultsNow);
    // Header rows come and go dynamically (+ Add header / the row's own ×)
    // -- a delegated listener on the whole group catches typing in any of
    // them (debounced) and both add/remove immediately, rather than
    // re-binding a listener to each row by hand.
    headersRows.addEventListener("input", saveFuzzDefaultsDebounced);
    headersRows.addEventListener("click", (e) => {
        if (e.target.closest("button")) saveFuzzDefaultsNow(); // the row's own "×" remove button
    });

    const fuzzButton = buildIconTextButton("button", LIGHTNING_FILLED_ICON_SVG, "Fuzz", { class: "primary", type: "submit" });
    const form = h("form", { class: "fuzz-form" }, [
        h("div", { class: "inline-form" }, [
            pathInput,
            wordlistPicker.element,
            extInput,
            h("label", { text: "Threads" }),
            threadsInput,
            fuzzButton,
        ]),
        advanced,
    ]);

    submitForm = () => form.requestSubmit();
    form.addEventListener("submit", async (e) => {
        e.preventDefault();
        const extensions = collectExtensions();
        const pauseOnStatus = collectPauseOnStatus();
        const headers = collectHeaders();
        const wordlistPath = wordlistPicker.getValue();
        if (!wordlistPath) {
            setFieldWarning(fuzzButton, "Select a wordlist first.", { outline: false, also: [wordlistPicker.element.querySelector("button")] });
            return;
        }
        const badRows = [...headersRows.querySelectorAll(".header-row")].filter((row) => !row._combinedInput._validate());
        if (badRows.length) {
            badRows[0]._combinedInput.focus();
            return;
        }

        try {
            await api(`/api/projects/${projectId}/targets/${targetId}/jobs`, {
                method: "POST",
                body: JSON.stringify({
                    path: pathInput.value || "/",
                    wordlist_files: [wordlistPath],
                    extensions,
                    threads: Math.min(Number(threadsInput.value) || 5, MAX_THREADS),
                    force_extensions: forceExtChoice,
                    authenticated: authenticatedCheckbox.checked,
                    pause_on_status: pauseOnStatus,
                    headers,
                    extra_args: customOptionsInput.value.trim(),
                    disabled_default_headers: collectDisabledDefaultHeaders(),
                }),
            });
            await onSubmitted();
        } catch (err) {
            setFieldWarning(fuzzButton, err.message, { outline: false });
        }
    });

    return {
        element: form,
        setPath: (path) => { pathInput.value = path; syncForceExt(); pathInput.focus(); },
    };
}

// ---- Wordlist picker (searchable, nested-folder-aware dropdown) --------

function buildWordlistPicker(tree, targetDefaultPath) {
    let selectedPath = "";
    let onSelectCallback = null; // set via onSelect() below, after construction
    // Which folders are currently expanded, keyed by their own prefix
    // string (e.g. "subdir1/subdir2/") -- persists across refreshTree()
    // rebuilds (star-toggling a wordlist, selecting one, or typing a
    // search all call it). Real, reported bug this fixes: renderDir() used
    // to start every folder collapsed on every single rebuild, so
    // starring a wordlist buried in one or more folders visibly snapped
    // them all shut right as you clicked the star.
    const expandedDirs = new Set();
    // The starred "default for new fuzzes" wordlist (app-wide, like
    // lastWordlist below) -- at most one at a time; starring a different
    // one replaces it outright (overwriting the pref, not toggling a set).
    let defaultWordlist = loadPref("defaultWordlist", null);

    const btnLabel = h("span", { text: "Select wordlist…" });
    const button = h("button", { type: "button", class: "wordlist-picker-btn" }, [btnLabel]);
    const { element: searchInputEl, input: searchInput } = buildSearchInput({ placeholder: "Search wordlists…" });
    const treeContainer = h("div", { class: "wordlist-tree" });
    const popup = h("div", { class: "wordlist-popup", hidden: "hidden" }, [searchInputEl, treeContainer]);
    const root = h("div", { class: "wordlist-picker" }, [button, popup]);

    function flatten(node, prefix) {
        let out = [];
        for (const child of node.children || []) {
            if (child.type === "file") out.push({ file: child, label: prefix + child.name });
            else out = out.concat(flatten(child, prefix + child.name + "/"));
        }
        return out;
    }
    let allFiles = flatten(tree, "");

    // The folder on disk can change while this form is open (a folder or file copied into the wordlists folder,
    // another folder chosen in Settings): every time the list is opened it is read again, so it is there at
    // once instead of after leaving the target and coming back (real, reported).
    async function reloadTree() {
        let fresh;
        try {
            fresh = await api("/api/wordlists");
        } catch (e) {
            return; // keeps what it had
        }
        tree = fresh;
        allFiles = flatten(tree, "");
        if (!popup.hidden) refreshTree();
    }

    function select(file, label) {
        selectedPath = file.path;
        btnLabel.textContent = wordlistBaseName(label);
        popup.hidden = true;
        refreshTree();
        savePref("lastWordlist", { path: file.path, label });
        if (onSelectCallback) onSelectCallback();
    }

    function fileRow(file, label) {
        const isDefault = defaultWordlist && defaultWordlist.path === file.path;
        const starBtn = h("button", {
            type: "button", class: `icon-btn wl-default-star${isDefault ? " active" : ""}`,
        });
        starBtn.innerHTML = isDefault ? STAR_FILLED_ICON_SVG : STAR_OUTLINE_ICON_SVG;
        attachTooltip(
            starBtn,
            "Default wordlist for NEW targets. This target already keeps whatever you pick below as its own default, starred or not.",
            280,
        );
        starBtn.addEventListener("click", (e) => {
            e.stopPropagation(); // never also select() this row
            defaultWordlist = isDefault ? null : { path: file.path, label };
            savePref("defaultWordlist", defaultWordlist);
            refreshTree();
        });

        // Only the file name, however deep the folder is (the folders above it are the tree itself);
        // in search results the folder path stays available as the hover text.
        const row = h("div", { class: "wl-file", title: label }, [starBtn, document.createTextNode(file.name)]);
        if (file.path === selectedPath) row.classList.add("selected");
        row.addEventListener("click", () => select(file, label));
        return row;
    }

    function renderDir(node, prefix) {
        const container = h("div", { class: "wl-children" });
        const entries = node.children || [];
        if (!entries.length) {
            container.appendChild(h("div", { class: "wl-empty", text: "(empty)" }));
            return container;
        }
        for (const child of entries) {
            if (child.type === "dir") {
                const dirKey = prefix + child.name + "/";
                const childBox = renderDir(child, dirKey);
                const isExpanded = expandedDirs.has(dirKey);
                childBox.hidden = !isExpanded;
                const arrow = h("span", { text: isExpanded ? "▾" : "▸" });
                const label = h("div", { class: "wl-dir-label" }, [arrow, document.createTextNode(child.name)]);
                label.addEventListener("click", () => {
                    childBox.hidden = !childBox.hidden;
                    arrow.textContent = childBox.hidden ? "▸" : "▾";
                    if (childBox.hidden) expandedDirs.delete(dirKey);
                    else expandedDirs.add(dirKey);
                });
                container.appendChild(h("div", { class: "wl-dir" }, [label, childBox]));
            } else {
                container.appendChild(fileRow(child, prefix + child.name));
            }
        }
        return container;
    }

    function renderFlat(matches) {
        const container = h("div", { class: "wl-children" });
        if (!matches.length) {
            container.appendChild(h("div", { class: "wl-empty", text: "No matches." }));
            return container;
        }
        matches.forEach((m) => container.appendChild(fileRow(m.file, m.label)));
        return container;
    }

    function refreshTree() {
        treeContainer.innerHTML = "";
        const query = searchInput.value.trim().toLowerCase();
        if (query) {
            treeContainer.appendChild(renderFlat(allFiles.filter((f) => f.label.toLowerCase().includes(query))));
        } else {
            treeContainer.appendChild(renderDir(tree, ""));
        }
    }
    searchInput.addEventListener("input", refreshTree);

    button.addEventListener("click", (e) => {
        e.stopPropagation();
        popup.hidden = !popup.hidden;
        if (!popup.hidden) {
            searchInput.focus();
            reloadTree();
        }
    });

    function onDocumentClick(e) {
        if (!document.body.contains(root)) {
            document.removeEventListener("click", onDocumentClick);
            return;
        }
        if (!root.contains(e.target)) popup.hidden = true;
    }
    document.addEventListener("click", onDocumentClick);

    // Priority, per explicit request: THIS TARGET's own saved default
    // (set via New Fuzz's autosaved options, 2026-09-23 -- see
    // buildNewFuzzForm) first, then the starred "default" wordlist
    // (app-wide, any project/target), then the last one actually picked
    // (also app-wide), then the hardcoded fallback -- each only if that
    // exact file still exists in this tree.
    const targetDefaultFile = targetDefaultPath && allFiles.find((f) => f.file.path === targetDefaultPath);
    const starredFile = defaultWordlist && allFiles.find((f) => f.file.path === defaultWordlist.path);
    const remembered = loadPref("lastWordlist", null);
    const rememberedFile = remembered && allFiles.find((f) => f.file.path === remembered.path);
    // Last resort: the bundled example wordlist if present, else simply the
    // first wordlist in the tree, so a fresh install never starts empty.
    const bundledFallback = allFiles.find((f) => f.label === "common_big.txt")
        || allFiles.find((f) => f.label === "test_wordlist.txt")
        || allFiles[0];
    const initialFile = targetDefaultFile || starredFile || rememberedFile || bundledFallback;
    if (initialFile) {
        selectedPath = initialFile.file.path;
        btnLabel.textContent = wordlistBaseName(targetDefaultFile ? targetDefaultFile.label
            : starredFile ? defaultWordlist.label
            : rememberedFile ? remembered.label
            : initialFile.label);
    }
    refreshTree();

    return {
        element: root,
        getValue: () => selectedPath,
        onSelect: (callback) => { onSelectCallback = callback; },
    };
}
