// Dashboard of the hyrts collector. Plain DOM and SVG, no dependencies: every
// string from the API goes through textContent, never innerHTML.

const SVGNS = "http://www.w3.org/2000/svg";
const main = document.getElementById("main");
const form = document.getElementById("filters");
const tip = document.getElementById("tip");

function h(tag, attrs = {}, ...kids) {
	const el = document.createElement(tag);
	for (const [k, v] of Object.entries(attrs)) {
		if (v === undefined || v === null || v === false) continue;
		if (k === "class") el.className = v;
		else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
		else el.setAttribute(k, v === true ? "" : String(v));
	}
	for (const kid of kids.flat()) {
		if (kid === null || kid === undefined || kid === false) continue;
		el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
	}
	return el;
}

function s(tag, attrs = {}, ...kids) {
	const el = document.createElementNS(SVGNS, tag);
	for (const [k, v] of Object.entries(attrs)) {
		if (v === undefined || v === null) continue;
		if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
		else el.setAttribute(k, String(v));
	}
	for (const kid of kids.flat()) {
		if (kid === null || kid === undefined) continue;
		el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
	}
	return el;
}

// ---- Formatting (Vietnamese).

const nf = new Intl.NumberFormat("vi-VN", { maximumFractionDigits: 1 });
const nf0 = new Intl.NumberFormat("vi-VN", { maximumFractionDigits: 0 });

function dur(sec) {
	if (!sec) return "0 giây";
	if (sec >= 3600) return `${nf.format(sec / 3600)} giờ`;
	if (sec >= 60) return `${nf0.format(sec / 60)} phút`;
	if (sec >= 10) return `${nf0.format(sec)} giây`;
	return `${nf.format(sec)} giây`;
}
const pct = (x) => `${nf0.format(x * 100)}%`;
function ago(t) {
	const d = (Date.now() - t) / 1000;
	if (d < 3600) return `${Math.max(1, Math.round(d / 60))} phút trước`;
	if (d < 86400) return `${Math.round(d / 3600)} giờ trước`;
	return `${Math.round(d / 86400)} ngày trước`;
}
const when = (t) => new Date(t).toLocaleString("vi-VN", { dateStyle: "short", timeStyle: "short" });
const dayLabel = (d) => `${d.slice(8, 10)}/${d.slice(5, 7)}`;

const LEVELS = {
	good: { icon: "✓", label: "Tốt" },
	warning: { icon: "!", label: "Cần chú ý" },
	serious: { icon: "▲", label: "Kém" },
	critical: { icon: "✕", label: "Nghiêm trọng" },
	none: { icon: "–", label: "Chưa đủ dữ liệu" },
};
const GRADE_TITLES = {
	selected: "Tỷ lệ test được chọn",
	fallback: "Chạy toàn bộ",
	overhead: "Chi phí của hyrts",
	speedup: "Tăng tốc",
	safety: "An toàn",
};
const REASONS = {
	go_mod: "go.mod / go.sum đổi",
	go_version: "Đổi phiên bản Go",
	build_tags: "Đổi build tags",
	vendor: "Thư mục vendor đổi",
	other: "Lý do khác",
};

function badge(level, text) {
	const l = LEVELS[level] ?? LEVELS.none;
	return h("span", { class: "badge" }, h("span", { class: `dot ${level}`, "aria-hidden": "true" }, l.icon), text ?? l.label);
}

// ---- Tooltip.

function showTip(evt, rows) {
	tip.replaceChildren(...rows);
	tip.hidden = false;
	const r = evt.target.getBoundingClientRect?.() ?? { left: evt.clientX, top: evt.clientY, width: 0 };
	const x = evt.clientX ?? r.left + r.width / 2;
	const y = evt.clientY ?? r.top;
	const w = tip.offsetWidth;
	tip.style.left = `${Math.min(window.innerWidth - w - 8, x + 14)}px`;
	tip.style.top = `${Math.max(8, y - tip.offsetHeight - 10)}px`;
}
const hideTip = () => (tip.hidden = true);
const tipValue = (value, label) => [h("div", { class: "v" }, h("span", { class: "key" }), value), h("div", { class: "k" }, label)];

// ---- Scales.

function niceMax(v) {
	if (v <= 0) return 1;
	const p = 10 ** Math.floor(Math.log10(v));
	for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= v) return m * p;
	return 10 * p;
}

function tableView(head, rows) {
	return h("details", { class: "table-view" }, h("summary", {}, "Xem dạng bảng"),
		h("div", { class: "scroll" }, h("table", {},
			h("thead", {}, h("tr", {}, head.map((c, i) => h("th", { class: i === 0 ? "l" : "" }, c)))),
			h("tbody", {}, rows.map((r) => h("tr", {}, r.map((c) => h("td", {}, c))))))));
}

// columnChart: one series of daily values, one column per day.
function columnChart(days, value, fmtAxis, fmtTip, tipLabel) {
	const wrap = h("div", { class: "chart" });
	const draw = () => {
		const W = Math.max(280, wrap.clientWidth || 600), H = 200, L = 52, R = 8, T = 10, B = 24;
		const vals = days.map(value);
		const max = niceMax(Math.max(...vals, 0));
		const y = (v) => T + (H - T - B) * (1 - v / max);
		const band = (W - L - R) / days.length;
		const bw = Math.min(24, Math.max(2, band - 2));
		const svg = s("svg", { viewBox: `0 0 ${W} ${H}`, height: H, role: "img", "aria-label": tipLabel });
		for (let i = 0; i <= 4; i++) {
			const v = (max / 4) * i;
			svg.append(s("line", { class: i === 0 ? "baseline" : "gridline", x1: L, x2: W - R, y1: y(v), y2: y(v) }),
				s("text", { x: L - 6, y: y(v) + 4, "text-anchor": "end" }, fmtAxis(v)));
		}
		const every = Math.ceil(days.length / Math.floor((W - L - R) / 44));
		days.forEach((d, i) => {
			const cx = L + band * i + band / 2;
			const v = vals[i];
			if (i % every === 0) svg.append(s("text", { x: cx, y: H - 6, "text-anchor": "middle" }, dayLabel(d.day)));
			const top = y(v), base = y(0), r = Math.min(4, bw / 2, base - top);
			const bar = v > 0
				? s("path", { class: "bar", d: `M${cx - bw / 2},${base} V${top + r} Q${cx - bw / 2},${top} ${cx - bw / 2 + r},${top} H${cx + bw / 2 - r} Q${cx + bw / 2},${top} ${cx + bw / 2},${top + r} V${base} Z` })
				: null;
			const show = (e) => { bar?.classList.add("on"); showTip(e, [...tipValue(fmtTip(v), tipLabel), h("div", { class: "k" }, `${dayLabel(d.day)} · ${d.runs} lần chạy`)]); };
			const hide = () => { bar?.classList.remove("on"); hideTip(); };
			svg.append(s("rect", { class: "hit", x: L + band * i, y: T, width: band, height: H - T - B, tabindex: 0,
				"aria-label": `${d.day}: ${fmtTip(v)}`, onpointermove: show, onpointerleave: hide, onfocus: show, onblur: hide }));
			if (bar) svg.append(bar);
		});
		wrap.replaceChildren(svg);
	};
	new ResizeObserver(() => draw()).observe(wrap);
	return wrap;
}

// lineChart: one series in [0, 1] per day, gaps where a day has no value.
function lineChart(days, value, label) {
	const wrap = h("div", { class: "chart" });
	const draw = () => {
		const W = Math.max(280, wrap.clientWidth || 600), H = 200, L = 52, R = 44, T = 10, B = 24;
		const x = (i) => L + ((W - L - R) * (days.length === 1 ? 0.5 : i / (days.length - 1)));
		const y = (v) => T + (H - T - B) * (1 - v);
		const svg = s("svg", { viewBox: `0 0 ${W} ${H}`, height: H, role: "img", "aria-label": label, tabindex: 0 });
		for (let i = 0; i <= 4; i++) {
			const v = i / 4;
			svg.append(s("line", { class: i === 0 ? "baseline" : "gridline", x1: L, x2: W - R, y1: y(v), y2: y(v) }),
				s("text", { x: L - 6, y: y(v) + 4, "text-anchor": "end" }, pct(v)));
		}
		const every = Math.ceil(days.length / Math.floor((W - L - R) / 44));
		days.forEach((d, i) => { if (i % every === 0) svg.append(s("text", { x: x(i), y: H - 6, "text-anchor": "middle" }, dayLabel(d.day))); });
		let path = "", area = "", seg = [];
		const flush = () => {
			if (seg.length) {
				path += seg.map(([i, v], k) => `${k ? "L" : "M"}${x(i)},${y(v)}`).join(" ") + " ";
				area += `M${x(seg[0][0])},${y(0)} ` + seg.map(([i, v]) => `L${x(i)},${y(v)}`).join(" ") + ` L${x(seg.at(-1)[0])},${y(0)} Z `;
			}
			seg = [];
		};
		days.forEach((d, i) => { const v = value(d); if (v === null) flush(); else seg.push([i, v]); });
		flush();
		svg.append(s("path", { class: "area", d: area }), s("path", { class: "line", d: path }));
		// Single points (a day alone between gaps) get a marker so they show.
		days.forEach((d, i) => {
			const v = value(d), prev = i > 0 ? value(days[i - 1]) : null, next = i < days.length - 1 ? value(days[i + 1]) : null;
			if (v !== null && prev === null && next === null) svg.append(s("circle", { class: "marker", cx: x(i), cy: y(v), r: 4 }));
		});
		const lastIdx = days.findLastIndex((d) => value(d) !== null);
		if (lastIdx >= 0) {
			const v = value(days[lastIdx]);
			svg.append(s("circle", { class: "marker", cx: x(lastIdx), cy: y(v), r: 4 }),
				s("text", { class: "label-strong", x: x(lastIdx) + 8, y: y(v) + 4 }, pct(v)));
		}
		const cross = s("line", { class: "cross", y1: T, y2: H - B, visibility: "hidden" });
		const dot = s("circle", { class: "marker", r: 4, visibility: "hidden" });
		svg.append(cross, dot);
		let cur = -1;
		const pick = (i, evt) => {
			cur = Math.max(0, Math.min(days.length - 1, i));
			const d = days[cur], v = value(d);
			cross.setAttribute("x1", x(cur)); cross.setAttribute("x2", x(cur)); cross.setAttribute("visibility", "visible");
			if (v === null) dot.setAttribute("visibility", "hidden");
			else { dot.setAttribute("cx", x(cur)); dot.setAttribute("cy", y(v)); dot.setAttribute("visibility", "visible"); }
			const r = svg.getBoundingClientRect();
			const e = evt ?? { clientX: r.left + (x(cur) / W) * r.width, clientY: r.top + (y(v ?? 0) / H) * r.height };
			showTip(e, [...tipValue(v === null ? "không có lần chạy chọn lọc" : pct(v), label), h("div", { class: "k" }, `${dayLabel(d.day)} · ${d.runs} lần chạy`)]);
		};
		const off = () => { cross.setAttribute("visibility", "hidden"); dot.setAttribute("visibility", "hidden"); hideTip(); };
		svg.append(s("rect", { class: "hit", x: L, y: T, width: W - L - R, height: H - T - B,
			onpointermove: (e) => { const r = svg.getBoundingClientRect(); const px = ((e.clientX - r.left) / r.width) * W;
				pick(Math.round(((px - L) / (W - L - R)) * (days.length - 1)), e); },
			onpointerleave: off }));
		svg.addEventListener("keydown", (e) => {
			if (e.key === "ArrowRight") pick(cur + 1); else if (e.key === "ArrowLeft") pick(cur < 0 ? days.length - 1 : cur - 1); else return;
			e.preventDefault();
		});
		svg.addEventListener("blur", off);
		wrap.replaceChildren(svg);
	};
	new ResizeObserver(() => draw()).observe(wrap);
	return wrap;
}

// barList: horizontal bars, category label left and value at the tip.
function barList(items, label) {
	const wrap = h("div", { class: "chart" });
	const draw = () => {
		const W = Math.max(280, wrap.clientWidth || 400), row = 30, L = 150, R = 48;
		const H = items.length * row + 4;
		const max = Math.max(...items.map((i) => i.value), 1);
		const svg = s("svg", { viewBox: `0 0 ${W} ${H}`, height: H, role: "img", "aria-label": label });
		svg.append(s("line", { class: "baseline", x1: L, x2: L, y1: 0, y2: H }));
		items.forEach((it, k) => {
			const cy = k * row + row / 2, len = ((W - L - R) * it.value) / max, bh = 16, r = Math.min(4, len / 2);
			svg.append(s("text", { x: L - 8, y: cy + 4, "text-anchor": "end", class: "label-strong" }, it.label));
			if (len > 0) svg.append(s("path", { class: "bar", d: `M${L},${cy - bh / 2} H${L + len - r} Q${L + len},${cy - bh / 2} ${L + len},${cy - bh / 2 + r} V${cy + bh / 2 - r} Q${L + len},${cy + bh / 2} ${L + len - r},${cy + bh / 2} H${L} Z` }));
			svg.append(s("text", { x: L + len + 6, y: cy + 4 }, it.text));
			const show = (e) => showTip(e, [...tipValue(it.text, it.label)]);
			svg.append(s("rect", { class: "hit", x: 0, y: k * row, width: W, height: row, tabindex: 0, "aria-label": `${it.label}: ${it.text}`,
				onpointermove: show, onpointerleave: hideTip, onfocus: show, onblur: hideTip }));
		});
		wrap.replaceChildren(svg);
	};
	new ResizeObserver(() => draw()).observe(wrap);
	return wrap;
}

// ---- State: the URL holds the filters, so every view is a link.

function state() {
	const p = new URLSearchParams(location.search);
	return { days: p.get("days") || "30", project: p.get("project") || "", branch: p.get("branch") || "", source: p.get("source") || "" };
}

function go(next) {
	const st = { ...state(), ...next };
	if (!st.project) st.branch = "";
	const p = new URLSearchParams();
	for (const [k, v] of Object.entries(st)) if (v && !(k === "days" && v === "30")) p.set(k, v);
	history.pushState(null, "", p.size ? `?${p}` : location.pathname);
	load();
}

form.addEventListener("change", (e) => {
	const t = e.target;
	go(t.name === "project" ? { project: t.value, branch: "" } : { [t.name]: t.value });
});
window.addEventListener("popstate", load);

function setOptions(select, values, current, allLabel) {
	const opts = [h("option", { value: "" }, allLabel), ...values.map((v) => h("option", { value: v }, v))];
	if (current && !values.includes(current)) opts.push(h("option", { value: current }, current));
	select.replaceChildren(...opts);
	select.value = current;
}

// ---- Rendering.

function crumbs(st) {
	const nav = document.getElementById("crumbs");
	const parts = [];
	const link = (text, next) => h("a", { href: "#", onclick: (e) => { e.preventDefault(); go(next); } }, text);
	parts.push(st.project ? link("Tất cả dự án", { project: "", branch: "" }) : h("span", { class: "here" }, "Tất cả dự án"));
	if (st.project) {
		parts.push(h("span", { class: "sep" }, "›"));
		parts.push(st.branch ? link(st.project, { branch: "" }) : h("span", { class: "here" }, st.project));
	}
	if (st.branch) parts.push(h("span", { class: "sep" }, "›"), h("span", { class: "here" }, st.branch));
	nav.replaceChildren(...parts);
}

function tiles(v) {
	const sum = v.summary;
	const hero = [
		{ label: "Thời gian test tiết kiệm", value: dur(sum.saved_sec), note: "ước tính, tổng các lần chạy chọn lọc" },
		{ label: "Số lần chạy", value: nf0.format(sum.runs), note: `${sum.ci_runs} trên CI · ${sum.runs - sum.ci_runs} local` },
		{ label: "Thời gian đã chạy", value: dur(sum.spent_sec), note: "chọn test + chạy test + cập nhật" },
		{ label: "Lần bắt lỗi sớm", value: nf0.format(sum.fail_runs), note: "lần chạy chọn lọc có test fail" },
	];
	return [
		h("div", { class: "overall" }, h("h2", {}, "Đánh giá chung"), badge(v.overall)),
		h("div", { class: "grid tiles" }, v.grades.map((g) => h("div", { class: "card tile" },
			h("div", { class: "label" }, GRADE_TITLES[g.key] ?? g.key),
			h("div", { class: "value" }, g.value),
			h("div", { class: "note" }, g.note),
			h("div", { class: "status" }, badge(g.level))))),
		h("div", { class: "grid tiles" }, hero.map((t) => h("div", { class: "card tile" },
			h("div", { class: "label" }, t.label), h("div", { class: "value" }, t.value), h("div", { class: "note" }, t.note)))),
	];
}

function charts(v) {
	const days = v.daily;
	const saved = h("div", { class: "card" }, h("h2", {}, "Thời gian test tiết kiệm mỗi ngày"),
		h("div", { class: "sub" }, "Tổng thời gian của các test không phải chạy (ước tính từ lúc collect)"),
		columnChart(days, (d) => d.saved_sec / 60, (m) => `${nf0.format(m)}p`, (m) => dur(m * 60), "Thời gian tiết kiệm"),
		tableView(["Ngày", "Lần chạy", "Tiết kiệm", "Chạy toàn bộ"], days.map((d) => [d.day, d.runs, dur(d.saved_sec), d.all_runs])));
	const ratio = h("div", { class: "card" }, h("h2", {}, "Tỷ lệ test được chọn mỗi ngày"),
		h("div", { class: "sub" }, "Trung vị của các lần chạy chọn lọc; càng thấp thì càng ít test phải chạy"),
		lineChart(days, (d) => d.median_selected_ratio, "Tỷ lệ test được chọn (trung vị)"),
		tableView(["Ngày", "Lần chạy", "Tỷ lệ được chọn"], days.map((d) => [d.day, d.runs, d.median_selected_ratio === null ? "–" : pct(d.median_selected_ratio)])));
	const out = [h("div", { class: "grid charts" }, saved, ratio)];
	if (v.reasons.length) {
		const items = v.reasons.map((r) => ({ label: REASONS[r.kind] ?? r.kind, value: r.runs, text: `${r.runs} lần` }));
		out.push(h("div", { class: "grid charts" }, h("div", { class: "card" }, h("h2", {}, "Vì sao phải chạy toàn bộ"),
			h("div", { class: "sub" }, `${v.summary.all_runs} trên ${v.summary.runs} lần chạy`),
			barList(items, "Lý do chạy toàn bộ"),
			tableView(["Lý do", "Số lần"], items.map((i) => [i.label, i.value])))));
	}
	return out;
}

function summaryTable(title, rows, nameOf, onPick, extra) {
	return h("section", { class: "card" }, h("h2", {}, title),
		h("div", { class: "scroll" }, h("table", {},
			h("thead", {}, h("tr", {}, ["", "Đánh giá", "Lần chạy", "Được chọn", "Chạy toàn bộ", "Tiết kiệm", "Tăng tốc", "Chi phí", "Verify", "Bỏ sót", "Lần cuối"]
				.map((c, i) => h("th", { class: i < 2 ? "l" : "" }, c)))),
			h("tbody", {}, rows.map((r) => h("tr", { class: "drill", tabindex: 0, onclick: () => onPick(r),
				onkeydown: (e) => { if (e.key === "Enter") onPick(r); } },
				h("td", {}, nameOf(r), extra?.(r)),
				h("td", { class: "l" }, badge(r.overall)),
				h("td", {}, nf0.format(r.runs)),
				h("td", {}, r.runs - r.all_runs ? pct(r.median_selected_ratio) : "–"),
				h("td", {}, r.runs ? pct(r.all_runs / r.runs) : "–"),
				h("td", {}, dur(r.saved_sec)),
				h("td", {}, r.speedup ? `${nf.format(r.speedup)}×` : "–"),
				h("td", {}, r.runs ? pct(r.overhead_ratio) : "–"),
				h("td", {}, r.verifies),
				h("td", { class: r.missed ? "fail" : "" }, r.missed),
				h("td", {}, r.last_time ? ago(r.last_time) : "–")))))));
}

function runsTable(runs) {
	return h("section", { class: "card" }, h("h2", {}, "Các lần chạy gần đây"),
		h("div", { class: "sub muted small" }, "100 lần mới nhất của hyrts run và hyrts verify"),
		h("div", { class: "scroll" }, h("table", {},
			h("thead", {}, h("tr", {}, ["Lúc", "Loại", "Nhánh", "Commit", "Nguồn", "File đổi", "Test chọn", "Gói", "Chọn test", "Chạy test", "Tiết kiệm", "Kết quả"]
				.map((c, i) => h("th", { class: i < 5 ? "l" : "" }, c)))),
			h("tbody", {}, runs.map((r) => h("tr", {},
				h("td", {}, when(r.time)),
				h("td", { class: "l" }, r.kind === "verify" ? "verify" : r.all ? "toàn bộ" : "chọn lọc"),
				h("td", { class: "l" }, r.branch ?? "–"),
				h("td", { class: "l" }, h("code", {}, r.commit ?? "–")),
				h("td", { class: "l" }, r.source === "ci" ? "CI" : `local${r.host ? ` · ${r.host}` : ""}`),
				h("td", {}, r.changed_files),
				h("td", { title: r.all_reason ?? "" }, `${r.tests_selected}/${r.tests_total}`),
				h("td", {}, r.packages),
				h("td", {}, dur(r.select_sec)),
				h("td", {}, dur(r.test_sec)),
				h("td", {}, dur(r.saved_sec)),
				h("td", { class: r.exit || r.missed ? "fail" : "" },
					r.missed ? `bỏ sót ${r.missed}` : r.exit ? `fail (${r.exit})` : "pass")))))));
}

let seq = 0;
async function load() {
	const st = state();
	crumbs(st);
	for (const k of ["days", "source"]) form.elements[k].value = st[k];
	main.classList.add("loading");
	const n = ++seq;
	const q = new URLSearchParams({ ...st, tz: String(-new Date().getTimezoneOffset()) });
	let v;
	try {
		const res = await fetch(`/api/view?${q}`, { headers: { Accept: "application/json" } });
		if (!res.ok) throw new Error(`${res.status} ${(await res.json().catch(() => ({}))).detail ?? res.statusText}`);
		v = await res.json();
	} catch (err) {
		if (n === seq) {
			main.classList.remove("loading");
			main.replaceChildren(h("p", { class: "fail" }, `Không tải được dữ liệu: ${err.message}`));
		}
		return;
	}
	if (n !== seq) return;
	document.getElementById("who").textContent = v.user;
	setOptions(form.elements.project, v.options.projects, st.project, "Tất cả");
	setOptions(form.elements.branch, v.options.branches, st.branch, "Tất cả");
	form.elements.branch.disabled = !st.project;

	const parts = [];
	if (v.summary.runs === 0 && v.summary.verifies === 0 && v.summary.collects === 0) {
		parts.push(h("div", { class: "card" }, h("h2", {}, "Chưa có dữ liệu trong khoảng này"),
			h("p", { class: "muted" }, "Đặt HYRTS_METRICS_URL và HYRTS_METRICS_TOKEN rồi chạy hyrts run; mỗi lần chạy gửi một bản ghi.")));
	} else {
		parts.push(...tiles(v), ...charts(v));
		if (v.projects) parts.push(summaryTable("Theo dự án", v.projects, (r) => r.project, (r) => go({ project: r.project, branch: "" })));
		if (v.branches) parts.push(summaryTable("Theo nhánh", v.branches, (r) => r.branch, (r) => go({ branch: r.branch }),
			(r) => (r.is_default ? h("span", { class: "tag" }, "mặc định") : null)));
		if (v.runs?.length) parts.push(runsTable(v.runs));
		if (v.truncated) parts.push(h("p", { class: "muted small" }, "Khoảng thời gian có quá nhiều bản ghi; số liệu chỉ tính 50.000 bản ghi đầu."));
	}
	main.replaceChildren(...parts);
	main.classList.remove("loading");
}

load();
