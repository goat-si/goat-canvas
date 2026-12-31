import { heroText, pricingCopy, mobileCopy, dashboardCopy, noticeCopy, ogCopy } from "./templateCopy.ts";
import type { LayerTreeInput, StyleInput } from "./types.ts";

export type TemplateLocale = "en" | "ko";

export interface TemplateDefinition {
  readonly id: string;
  readonly width: number;
  readonly height: number;
  readonly name: Readonly<Record<TemplateLocale, string>>;
}

const FONT = 'Pretendard, "Apple SD Gothic Neo", "Noto Sans KR", sans-serif';
const INK = "#101828";
const MUTED = "#667085";
const LINE = "#e4e7ec";
const BLUE = "#254fdb";
const GREEN = "#12b76a";

function node(
  tag: string,
  name: string,
  styles: StyleInput = {},
  content?: string | readonly LayerTreeInput[],
  attrs?: LayerTreeInput["attrs"],
): LayerTreeInput {
  return {
    tag,
    name,
    styles,
    ...(typeof content === "string" ? { text: content } : content ? { children: content } : {}),
    ...(attrs ? { attrs } : {}),
  };
}

const row = (gap: number, more: StyleInput = {}): StyleInput => ({ display: "flex", "align-items": "center", gap, ...more });
const column = (gap: number, more: StyleInput = {}): StyleInput => ({ display: "flex", "flex-direction": "column", gap, ...more });
const label = (text: string, more: StyleInput = {}): LayerTreeInput => node("span", "Label", { "font-size": 12, "font-weight": 650, "letter-spacing": "0.04em", ...more }, text);
const button = (text: string, primary = true): LayerTreeInput =>
  node("button", text, {
    "font-size": 14,
    "font-weight": 650,
    padding: "12px 18px",
    "border-radius": 10,
    border: primary ? "1px solid #101828" : `1px solid ${LINE}`,
    background: primary ? INK : "#ffffff",
    color: primary ? "#ffffff" : INK,
  }, text);
const svg = (name: string, width: number, height: number, children: readonly LayerTreeInput[], more: StyleInput = {}): LayerTreeInput =>
  node("svg", name, { width, height, "flex-shrink": 0, ...more }, children, { viewBox: `0 0 ${width} ${height}`, "aria-hidden": "true" });
const path = (d: string, styles: StyleInput): LayerTreeInput => node("path", "Vector path", styles, undefined, { d });
const rect = (x: number, y: number, width: number, height: number, styles: StyleInput, radius?: number): LayerTreeInput =>
  node("rect", "Vector rectangle", styles, undefined, { x, y, width, height, ...(radius ? { rx: radius, ry: radius } : {}) });
const circle = (cx: number, cy: number, radius: number, styles: StyleInput): LayerTreeInput =>
  node("circle", "Vector circle", styles, undefined, { cx, cy, r: radius });

function saasHero(locale: TemplateLocale): LayerTreeInput {
  const copy = heroText[locale];
  return node("section", "SaaS Landing Hero", {
    width: 1440,
    height: 900,
    "box-sizing": "border-box",
    display: "flex",
    "flex-direction": "column",
    background: "#fbfaf8",
    color: INK,
    "font-family": FONT,
    "word-break": "keep-all",
  }, [
    node("header", "Navigation", row(28, { height: 76, padding: "0 72px", "box-sizing": "border-box", "border-bottom": "1px solid #eceae7" }), [
      node("div", "Brand", row(10, { flex: 1 }), [
        svg("Brand mark", 28, 28, [
          rect(2, 2, 24, 24, { fill: INK }, 8),
          path("M8 14.5l4 4 8-9", { fill: "none", stroke: "#ffffff", "stroke-width": 2.5, "stroke-linecap": "round", "stroke-linejoin": "round" }),
        ]),
        node("span", "Wordmark", { "font-size": 18, "font-weight": 750, "letter-spacing": "-0.03em" }, "northstar"),
      ]),
      node("nav", "Navigation links", row(26, { "font-size": 14, color: MUTED }), [
        node("a", "Product link", {}, locale === "ko" ? "제품" : "Product"),
        node("a", "Solutions link", {}, locale === "ko" ? "솔루션" : "Solutions"),
        node("a", "Resources link", {}, locale === "ko" ? "리소스" : "Resources"),
      ]),
      node("a", "Login link", { "font-size": 14, color: MUTED }, locale === "ko" ? "로그인" : "Log in"),
      button(locale === "ko" ? "시작하기" : "Get started"),
    ]),
    node("main", "Hero content", row(56, { flex: 1, padding: "82px 72px 68px", "box-sizing": "border-box", "align-items": "stretch" }), [
      node("div", "Hero copy", column(24, { flex: 1, "justify-content": "center", "padding-bottom": 30 }), [
        label(copy.eyebrow, { color: BLUE, "font-size": 12 }),
        node("h1", "Hero headline", { "font-size": 64, "font-weight": 760, "line-height": locale === "ko" ? 1.28 : 1.05, "letter-spacing": locale === "ko" ? "normal" : "-0.055em", "max-width": 590 }, copy.title),
        node("p", "Hero description", { "font-size": 18, "line-height": 1.55, color: MUTED, "max-width": 510 }, copy.body),
        node("div", "Hero actions", row(12, { "margin-top": 6 }), [button(copy.primary), button(copy.secondary, false)]),
        node("p", "Trust note", { "font-size": 12, "font-weight": 600, color: "#586478", "margin-top": 24 }, copy.trusted),
      ]),
      node("div", "Product preview frame", { flex: 1, position: "relative", "min-width": 0, "border-radius": 24, background: "#e9efff", padding: 22, "box-shadow": "0 24px 60px rgba(16,24,40,0.10)" }, [
        node("div", "Blue accent", { position: "absolute", width: 86, height: 86, right: -18, top: -18, "border-radius": 999, background: "#b8c9ff", opacity: "0.85" }),
        node("div", "Product card", column(22, { position: "relative", height: "100%", padding: 26, "box-sizing": "border-box", background: "#ffffff", "border-radius": 16, border: "1px solid #dce4ff" }), [
          node("div", "Product heading", row(12, { "padding-bottom": 18, "border-bottom": `1px solid ${LINE}` }), [
            node("div", "Workspace icon", { width: 38, height: 38, "border-radius": 12, background: INK, display: "flex", "align-items": "center", "justify-content": "center", color: "#ffffff", "font-size": 14, "font-weight": 750 }, "N"),
            node("div", "Project title", column(3, { flex: 1 }), [
              node("h2", "Project name", { "font-size": 16, "font-weight": 700 }, locale === "ko" ? "봄 캠페인" : "Spring campaign"),
              node("p", "Project meta", { "font-size": 12, color: MUTED }, locale === "ko" ? "마케팅 · 12명" : "Marketing · 12 people"),
            ]),
            node("span", "Status", { "font-size": 12, "font-weight": 650, color: "#027a48", background: "#ecfdf3", padding: "6px 9px", "border-radius": 999 }, locale === "ko" ? "진행 중" : "On track"),
          ]),
          node("div", "Progress label", row(8, { "justify-content": "space-between" }), [
            label(copy.activity, { "letter-spacing": "0", color: INK }),
            node("span", "Progress value", { "font-size": 12, "font-weight": 650, color: BLUE }, "72%"),
          ]),
          node("div", "Progress bar", { height: 8, background: "#edf0f5", "border-radius": 999 }, [node("div", "Progress fill", { width: "72%", height: 8, background: BLUE, "border-radius": 999 })]),
          node("p", "Activity description", { "font-size": 13, color: MUTED, "line-height": 1.45 }, copy.activityBody),
          node("div", "Activity list", column(12, { "margin-top": "auto" }), [
            node("div", "Activity row", row(12, { padding: "13px 0", "border-top": `1px solid ${LINE}` }), [
              node("span", "Completed indicator", { width: 24, height: 24, "border-radius": 999, background: "#ecfdf3", color: GREEN, display: "flex", "align-items": "center", "justify-content": "center", "font-size": 13, "font-weight": 750 }, "✓"),
              node("span", "Activity text", { flex: 1, "font-size": 13, "font-weight": 600 }, locale === "ko" ? "콘텐츠 방향 확정" : "Content direction approved"),
              node("span", "Activity time", { "font-size": 12, color: "#586478" }, "09:42"),
            ]),
            node("div", "Activity row", row(12, { padding: "13px 0", "border-top": `1px solid ${LINE}` }), [
              node("span", "Completed indicator", { width: 24, height: 24, "border-radius": 999, background: "#eef4ff", color: BLUE, display: "flex", "align-items": "center", "justify-content": "center", "font-size": 13, "font-weight": 750 }, "↗"),
              node("span", "Activity text", { flex: 1, "font-size": 13, "font-weight": 600 }, locale === "ko" ? "리뷰 요청 3건 도착" : "3 reviews waiting"),
              node("span", "Activity time", { "font-size": 12, color: "#586478" }, "10:08"),
            ]),
          ]),
        ]),
      ]),
    ]),
  ]);
}

function pricingTemplate(locale: TemplateLocale): LayerTreeInput {
  const copy = pricingCopy[locale];
  const plans = locale === "ko"
    ? [
      { name: "Starter", note: "작은 팀의 첫 프로젝트에", price: "₩19,000", accent: false, features: ["워크스페이스 3개", "기본 분석", "이메일 지원"] },
      { name: "Team", note: "여러 프로젝트를 진행하는 팀에", price: "₩49,000", accent: true, features: ["워크스페이스 무제한", "고급 분석", "우선 지원"] },
      { name: "Studio", note: "여러 부서를 관리하는 조직에", price: "₩99,000", accent: false, features: ["권한 관리", "감사 로그", "전담 매니저"] },
    ]
    : [
      { name: "Starter", note: "A clear start for small teams", price: "$19", accent: false, features: ["3 workspaces", "Core analytics", "Email support"] },
      { name: "Team", note: "For teams juggling several projects", price: "$49", accent: true, features: ["Unlimited workspaces", "Advanced analytics", "Priority support"] },
      { name: "Studio", note: "For teams ready to expand", price: "$99", accent: false, features: ["Role permissions", "Audit history", "Dedicated success lead"] },
    ];
  return node("section", "Linear-style Pricing Table", {
    width: 1440,
    height: 900,
    "box-sizing": "border-box",
    background: "#f7f8fa",
    color: INK,
    "font-family": FONT,
    "word-break": "keep-all",
    padding: "64px 72px",
  }, [
    node("header", "Pricing header", column(16, { "align-items": "center", "text-align": "center" }), [
      label(copy.eyebrow, { color: BLUE }),
      node("h1", "Pricing headline", { "font-size": 52, "font-weight": 760, "line-height": locale === "ko" ? 1.28 : 1.06, "letter-spacing": locale === "ko" ? "normal" : "-0.055em" }, copy.title),
      node("p", "Pricing description", { "font-size": 17, color: MUTED, "line-height": 1.5, "max-width": 520 }, copy.body),
      node("div", "Billing controls", row(4, { padding: 4, background: "#eef0f4", "border-radius": 10, "margin-top": 8 }), [
        node("button", "Monthly option", { "font-size": 13, "font-weight": 650, padding: "9px 14px", border: "none", background: "#ffffff", color: INK, "border-radius": 7, "box-shadow": "0 1px 3px rgba(16,24,40,0.12)" }, copy.monthly),
        node("button", "Annual option", { "font-size": 13, "font-weight": 600, padding: "9px 14px", border: "none", background: "transparent", color: MUTED }, copy.annual),
        node("span", "Annual savings", { "font-size": 12, "font-weight": 700, color: "#027a48", padding: "4px 8px", "border-radius": 999 }, copy.save),
      ]),
    ]),
    node("div", "Plan cards", row(16, { "align-items": "stretch", "margin-top": 38 }), plans.map((plan) => node("article", `${plan.name} plan`, column(18, {
      flex: 1,
      padding: 24,
      "box-sizing": "border-box",
      background: plan.accent ? INK : "#ffffff",
      color: plan.accent ? "#ffffff" : INK,
      border: plan.accent ? `1px solid ${INK}` : `1px solid ${LINE}`,
      "border-radius": 14,
      "box-shadow": plan.accent ? "0 16px 36px rgba(16,24,40,0.14)" : "0 4px 16px rgba(16,24,40,0.04)",
    }), [
      node("div", "Plan heading", column(7), [
        node("h2", "Plan name", { "font-size": 18, "font-weight": 720 }, plan.name),
        node("p", "Plan note", { "font-size": 13, color: plan.accent ? "#c9d2e3" : MUTED }, plan.note),
      ]),
      node("div", "Plan price", row(6, { "align-items": "baseline", "margin-top": 12 }), [
        node("span", "Price", { "font-size": 42, "font-weight": 760, "letter-spacing": "-0.05em" }, plan.price),
        node("span", "Price period", { "font-size": 13, color: plan.accent ? "#c9d2e3" : MUTED }, locale === "ko" ? "/월" : "/ month"),
      ]),
      node("button", "Plan action", { "font-size": 13, "font-weight": 700, padding: "11px 14px", "border-radius": 8, border: plan.accent ? "1px solid #ffffff" : `1px solid ${INK}`, background: plan.accent ? "#ffffff" : INK, color: plan.accent ? INK : "#ffffff" }, copy.choose),
      node("ul", "Plan features", column(11, { "margin-top": "auto", "padding-top": 18, "border-top": plan.accent ? "1px solid #344054" : `1px solid ${LINE}` }), plan.features.map((feature) => node("li", "Included feature", row(9, { "font-size": 13, "font-weight": 550 }), [
        node("span", "Included check", { width: 18, height: 18, "border-radius": 999, display: "flex", "align-items": "center", "justify-content": "center", background: plan.accent ? "#344054" : "#eef4ff", color: plan.accent ? "#ffffff" : BLUE, "font-size": 12, "font-weight": 750 }, "✓"),
        node("span", "Feature text", {}, feature),
      ]))),
    ]))),
    node("div", "Comparison note", row(12, { "justify-content": "center", "margin-top": 28, color: MUTED }), [
      node("span", "Comparison icon", { width: 22, height: 22, "border-radius": 999, background: "#e9efff", color: BLUE, display: "flex", "align-items": "center", "justify-content": "center", "font-size": 12, "font-weight": 750 }, "i"),
      node("span", "Comparison text", { "font-size": 13, "font-weight": 600 }, copy.compare),
    ]),
  ]);
}

function mobileOnboarding(locale: TemplateLocale): LayerTreeInput {
  const copy = mobileCopy[locale];
  return node("section", "Mobile App Onboarding Screen", {
    width: 390,
    height: 844,
    "box-sizing": "border-box",
    display: "flex",
    "flex-direction": "column",
    background: "#f5f7fb",
    color: INK,
    "font-family": FONT,
    "word-break": "keep-all",
    padding: "24px 22px 20px",
  }, [
    node("header", "Onboarding header", row(10, { "justify-content": "space-between" }), [
      node("div", "App logo", row(8), [
        svg("Logo mark", 26, 26, [rect(1, 1, 24, 24, { fill: BLUE }, 8), path("M13 6l1.5 4.5L19 12l-4.5 1.5L13 18l-1.5-4.5L7 12l4.5-1.5L13 6z", { fill: "#ffffff" })]),
        node("span", "App name", { "font-size": 15, "font-weight": 750, "letter-spacing": "-0.02em" }, "daymark"),
      ]),
      node("span", "Step indicator", { "font-size": 12, "font-weight": 650, color: MUTED }, copy.step),
    ]),
    node("div", "Progress indicator", row(5, { "margin-top": 28 }), [
      node("span", "Progress step", { flex: 1, height: 5, background: BLUE, "border-radius": 999 }),
      node("span", "Progress step", { flex: 1, height: 5, background: BLUE, "border-radius": 999 }),
      node("span", "Progress step", { flex: 1, height: 5, background: "#dfe5f2", "border-radius": 999 }),
    ]),
    node("main", "Onboarding content", column(20, { flex: 1, "justify-content": "center", "align-items": "center", "text-align": "center" }), [
      node("div", "Focus illustration", { width: 204, height: 204, position: "relative", display: "flex", "align-items": "center", "justify-content": "center", background: "#e9efff", "border-radius": 72, "box-shadow": "inset 0 0 0 1px #d8e2ff" }, [
        node("div", "Illustration orbit", { position: "absolute", width: 146, height: 146, "border-radius": 999, border: "1px solid #b8c9ff" }),
        svg("Illustration spark", 92, 92, [circle(46, 46, 32, { fill: BLUE }), path("M46 22v48M22 46h48", { stroke: "#ffffff", "stroke-width": 4, "stroke-linecap": "round" })]),
        node("div", "Illustration dot", { position: "absolute", width: 14, height: 14, right: 32, top: 31, "border-radius": 999, background: "#f79009", border: "3px solid #e9efff" }),
      ]),
      node("p", "Greeting", { "font-size": 13, "font-weight": 650, color: BLUE }, copy.greeting),
      node("h1", "Onboarding headline", { "font-size": 32, "font-weight": 760, "line-height": locale === "ko" ? 1.28 : 1.08, "letter-spacing": locale === "ko" ? "normal" : "-0.045em", "max-width": 320 }, copy.title),
      node("p", "Onboarding description", { "font-size": 15, "line-height": 1.55, color: MUTED, "max-width": 300 }, copy.body),
      node("span", "Onboarding quote", { "font-size": 12, "font-weight": 600, color: "#586478", "margin-top": 2 }, copy.quote),
    ]),
    node("footer", "Onboarding actions", column(10, { "align-items": "stretch" }), [button(copy.continue), node("button", "Skip action", { "font-size": 13, "font-weight": 600, color: MUTED, background: "transparent", border: "none", padding: "8px 12px" }, copy.skip)]),
  ]);
}

function dashboard(locale: TemplateLocale): LayerTreeInput {
  const copy = dashboardCopy[locale];
  const metrics = [
    { label: copy.revenue, value: locale === "ko" ? "8,640만 원" : "$86.4k", delta: "+12.8%", color: BLUE },
    { label: copy.active, value: "2,842", delta: "+8.4%", color: GREEN },
    { label: copy.velocity, value: locale === "ko" ? "18.6일" : "18.6d", delta: locale === "ko" ? "−2.1일" : "−2.1d", color: "#f79009" },
    { label: copy.satisfaction, value: "94.2%", delta: "+4.6%", color: "#9e77ed" },
  ];
  const updates: readonly [string, string, string][] = locale === "ko"
    ? [
      ["09:42", "새 캠페인 목표가 승인되었습니다", BLUE],
      ["08:18", "주간 리포트가 준비되었습니다", GREEN],
      ["어제", "민지가 팀에 합류했습니다", "#9e77ed"],
    ]
    : [
      ["09:42", "New campaign goal approved", BLUE],
      ["08:18", "Weekly report is ready", GREEN],
      ["Yesterday", "Minji joined the team", "#9e77ed"],
    ];
  return node("section", "Dashboard KPI Cards", {
    width: 1440,
    height: 900,
    "box-sizing": "border-box",
    display: "flex",
    background: "#f8f9fc",
    color: INK,
    "font-family": FONT,
    "word-break": "keep-all",
  }, [
    node("aside", "Sidebar", column(28, { width: 224, "box-sizing": "border-box", padding: "30px 18px", background: "#111827", color: "#ffffff" }), [
      node("div", "Sidebar brand", row(9, { padding: "0 10px" }), [
        svg("Brand mark", 26, 26, [rect(1, 1, 24, 24, { fill: BLUE }, 7), path("M8 14.5l4 4 8-9", { fill: "none", stroke: "#ffffff", "stroke-width": 2.5, "stroke-linecap": "round", "stroke-linejoin": "round" })]),
        node("span", "Brand name", { "font-size": 15, "font-weight": 750 }, "northstar"),
      ]),
      node("div", "Workspace switcher", row(9, { padding: "9px 10px", background: "#1d2939", "border-radius": 9 }), [node("span", "Workspace dot", { width: 8, height: 8, "border-radius": 999, background: GREEN }), node("span", "Workspace name", { flex: 1, "font-size": 12, "font-weight": 650 }, copy.workspace), node("span", "Workspace chevron", { "font-size": 12, color: "#bcc2cf" }, "⌄")]),
      node("nav", "Sidebar navigation", column(5), [
        label(locale === "ko" ? "워크스페이스" : "Workspace", { color: "#bcc2cf", "font-size": 12, padding: "0 10px" }),
        node("div", "Overview item", row(10, { padding: "10px", background: "#253b80", "border-radius": 8, "font-size": 13, "font-weight": 650 }), [node("span", "Overview icon", { width: 18, height: 18, "border-radius": 5, background: "#8ea5ff" }), node("span", "Overview label", {}, copy.overview)]),
        node("div", "Projects item", row(10, { padding: "10px", color: "#bcc2cf", "font-size": 13 }), [node("span", "Projects icon", { width: 18, height: 18, "border-radius": 5, border: "1px solid #667085" }), node("span", "Projects label", {}, locale === "ko" ? "프로젝트" : "Projects")]),
        node("div", "Reports item", row(10, { padding: "10px", color: "#bcc2cf", "font-size": 13 }), [node("span", "Reports icon", { width: 18, height: 18, "border-radius": 5, border: "1px solid #667085" }), node("span", "Reports label", {}, locale === "ko" ? "리포트" : "Reports")]),
      ]),
      node("div", "Sidebar footer", row(10, { margin: "auto 10px 0", padding: "14px 0 0", "border-top": "1px solid #253041", color: "#bcc2cf" }), [node("span", "User avatar", { width: 30, height: 30, "border-radius": 999, background: "#d1e9ff", color: "#175cd3", display: "flex", "align-items": "center", "justify-content": "center", "font-size": 12, "font-weight": 750 }, "MN"), node("span", "User name", { "font-size": 12, "font-weight": 600 }, locale === "ko" ? "민아" : "Mina")]),
    ]),
    node("main", "Dashboard content", column(26, { flex: 1, padding: "34px 42px", "box-sizing": "border-box", "min-width": 0 }), [
      node("header", "Dashboard toolbar", row(20, { "justify-content": "space-between" }), [
        node("div", "Dashboard heading", column(7), [node("h1", "Dashboard title", { "font-size": 30, "font-weight": 760, "letter-spacing": locale === "ko" ? "normal" : "-0.04em" }, copy.title), node("p", "Dashboard description", { "font-size": 13, color: MUTED }, copy.body)]),
        node("button", "Date range", { "font-size": 12, "font-weight": 650, color: MUTED, background: "#ffffff", border: `1px solid ${LINE}`, "border-radius": 8, padding: "10px 12px" }, copy.range),
      ]),
      node("div", "KPI cards", row(14, { "align-items": "stretch" }), metrics.map((metric) => node("article", `${metric.label} KPI`, column(12, { flex: 1, padding: 18, background: "#ffffff", border: `1px solid ${LINE}`, "border-radius": 12, "box-shadow": "0 2px 6px rgba(16,24,40,0.03)" }), [
        node("div", "KPI label", row(8, { "justify-content": "space-between" }), [label(metric.label, { "font-size": 12, "letter-spacing": "0", color: MUTED }), node("span", "Metric dot", { width: 7, height: 7, "border-radius": 999, background: metric.color })]),
        node("div", "KPI value", { "font-size": 28, "font-weight": 750, "letter-spacing": "-0.04em", "font-variant-numeric": "tabular-nums" }, metric.value),
        node("div", "KPI delta", row(6), [node("span", "KPI delta value", { "font-size": 12, "font-weight": 700, color: "#08744e" }, metric.delta), node("span", "KPI delta note", { "font-size": 12, color: MUTED }, copy.vs)]),
      ]))),
      node("div", "Dashboard detail panels", row(14, { flex: 1, "align-items": "stretch", "min-height": 0 }), [
        node("article", "Revenue chart", column(18, { flex: 1, padding: 20, background: "#ffffff", border: `1px solid ${LINE}`, "border-radius": 12 }), [
          node("div", "Chart heading", row(10, { "justify-content": "space-between" }), [node("h2", "Chart title", { "font-size": 15, "font-weight": 700 }, locale === "ko" ? "일별 매출" : "Daily revenue"), node("span", "Chart legend", { "font-size": 12, color: MUTED }, locale === "ko" ? "이번 달" : "This month")]),
          svg("Revenue chart", 560, 300, [
            path("M20 250H540M20 190H540M20 130H540M20 70H540", { fill: "none", stroke: "#eef0f4", "stroke-width": 1 }),
            path("M20 232C70 220 86 190 132 202S190 235 236 174S302 158 344 132S416 160 455 102S500 92 540 58V250H20Z", { fill: "#e9efff" }),
            path("M20 232C70 220 86 190 132 202S190 235 236 174S302 158 344 132S416 160 455 102S500 92 540 58", { fill: "none", stroke: BLUE, "stroke-width": 3, "stroke-linecap": "round" }),
            circle(455, 102, 5, { fill: "#ffffff", stroke: BLUE, "stroke-width": 3 }),
          ]),
          node("div", "Chart axis", row(8, { "justify-content": "space-between", color: "#586478", "font-size": 12 }), ["01", "08", "15", "22", "30"].map((day) => node("span", "Axis label", {}, day))),
        ]),
        node("article", "Latest updates card", column(18, { width: 310, padding: 20, background: "#ffffff", border: `1px solid ${LINE}`, "border-radius": 12 }), [
          node("h2", "Latest updates heading", { "font-size": 15, "font-weight": 700 }, copy.updates),
          ...updates.map(([time, text, color]) => node("div", "Update row", row(10, { padding: "13px 0", "border-top": `1px solid ${LINE}` }), [
            node("span", "Update marker", { width: 8, height: 8, "border-radius": 999, background: color }),
            node("div", "Update copy", column(3, { flex: 1 }), [
              node("span", "Update time", { "font-size": 12, color: "#586478" }, time),
              node("span", "Update text", { "font-size": 12, "font-weight": 600, "line-height": 1.4 }, text),
            ]),
          ])),
        ]),
      ]),
    ]),
  ]);
}

function koreanNotice(locale: TemplateLocale): LayerTreeInput {
  const copy = noticeCopy[locale];
  return node("section", "Korean Notice/Event Poster Card", {
    width: 1080,
    height: 1350,
    "box-sizing": "border-box",
    display: "flex",
    "flex-direction": "column",
    padding: "56px 58px",
    background: "#f5efe7",
    color: "#2b211c",
    "font-family": FONT,
    "word-break": "keep-all",
  }, [
    node("header", "Poster header", row(16, { "justify-content": "space-between" }), [
      node("span", "Poster brand", { "font-size": 16, "font-weight": 750, "letter-spacing": "0.03em" }, "morrow / studio"),
      label(copy.season, { color: "#8e5e44", "font-size": 12 }),
    ]),
    node("div", "Poster illustration", { flex: 1, position: "relative", "min-height": 410, "margin-top": 28, overflow: "hidden", "border-radius": 18, background: "#e5d4c1" }, [
      node("div", "Sun shape", { position: "absolute", width: 260, height: 260, right: 70, top: 54, "border-radius": 999, background: "#f4a261", opacity: "0.92" }),
      node("div", "Abstract block", { position: "absolute", width: 310, height: 150, left: 70, bottom: 58, background: "#6b8f71", "border-radius": "84px 84px 8px 8px", transform: "rotate(-9deg)" }),
      node("div", "Abstract block", { position: "absolute", width: 230, height: 230, left: 400, bottom: -72, background: "#b85c4a", "border-radius": 999, opacity: "0.86" }),
      svg("Botanical line art", 620, 410, [
        path("M312 385C320 315 300 240 335 150C353 104 390 80 430 35", { fill: "none", stroke: "#2b211c", "stroke-width": 3, "stroke-linecap": "round", opacity: "0.6" }),
        path("M329 246C273 235 245 196 250 156C302 158 332 192 329 246Z", { fill: "#d89a67", opacity: "0.9" }),
        path("M333 190C367 141 409 130 447 143C425 188 387 206 333 190Z", { fill: "#9cb896", opacity: "0.9" }),
        path("M313 300C265 295 230 269 214 231C261 226 300 252 313 300Z", { fill: "#e1b28a", opacity: "0.9" }),
      ], { position: "absolute", left: 210, top: 0, width: 620, height: 410, opacity: "0.9" }),
      node("span", "Illustration caption", { position: "absolute", left: 26, bottom: 22, "font-size": 12, "font-weight": 650, color: "#7b6252", "letter-spacing": "0.08em" }, "MORROW 04"),
    ]),
    node("main", "Poster copy", column(18, { padding: "36px 8px 0" }), [
      label(locale === "ko" ? "초대합니다" : "YOU ARE INVITED", { color: "#8e5e44", "font-size": 12 }),
      node("h1", "Event title", { "font-size": 58, "font-weight": 760, "line-height": locale === "ko" ? 1.28 : 1.08, "letter-spacing": locale === "ko" ? "normal" : "-0.055em", "max-width": 700 }, copy.title),
      node("p", "Event subtitle", { "font-size": 18, "line-height": 1.55, color: "#6d5b50", "max-width": 650 }, copy.subtitle),
      node("div", "Event details", row(14, { "margin-top": 12, "padding": "18px 0", "border-top": "1px solid #d4bca7", "border-bottom": "1px solid #d4bca7" }), [
        node("div", "Event date", column(5, { flex: 1 }), [label(locale === "ko" ? "날짜" : "DATE", { color: "#8e5e44", "font-size": 12 }), node("span", "Date value", { "font-size": 15, "font-weight": 700 }, copy.date)]),
        node("div", "Event time", column(5, { flex: 1 }), [label(locale === "ko" ? "시간" : "TIME", { color: "#8e5e44", "font-size": 12 }), node("span", "Time value", { "font-size": 15, "font-weight": 700 }, copy.time)]),
        node("div", "Event place", column(5, { flex: 1 }), [label(locale === "ko" ? "장소" : "PLACE", { color: "#8e5e44", "font-size": 12 }), node("span", "Place value", { "font-size": 15, "font-weight": 700 }, copy.place)]),
      ]),
      node("div", "Poster footer", row(16, { "justify-content": "space-between", "align-items": "flex-end", "margin-top": 10 }), [node("p", "Poster note", { "font-size": 12, "font-weight": 600, color: "#8e7666" }, copy.note), button(copy.action)],),
    ]),
  ]);
}

function socialCard(locale: TemplateLocale): LayerTreeInput {
  const copy = ogCopy[locale];
  return node("section", "OG Social Share Card", {
    width: 1200,
    height: 630,
    "box-sizing": "border-box",
    overflow: "hidden",
    background: "#132553",
    color: "#ffffff",
    "font-family": FONT,
    "word-break": "keep-all",
    padding: "58px 64px",
  }, [
    svg("Annotated sketches", 510, 440, [
      path("M108 52L421 104L372 397L59 346Z", { fill: "#839bed" }),
      path("M39 119L363 35L434 311L110 395Z", { fill: "#ffbe71" }),
      rect(90, 90, 321, 254, { fill: "#f7f5ed" }, 6),
      rect(114, 114, 114, 14, { fill: INK }, 3),
      rect(114, 143, 197, 6, { fill: "#c2c8cf" }, 3),
      rect(114, 158, 166, 6, { fill: "#c2c8cf" }, 3),
      rect(114, 190, 120, 124, { fill: "#aac5ed" }, 4),
      circle(175, 252, 40, { fill: BLUE }),
      rect(249, 190, 138, 124, { fill: "#e3dfd4" }, 4),
      path("M259 304L307 221L339 261L355 225L381 304Z", { fill: "#176954" }),
      path("M241 175C195 157 94 174 89 251S184 350 234 315C285 275 278 181 198 168M216 202C260 106 402 84 461 146M441 151L462 146L464 122", { fill: "none", stroke: "#e9492c", "stroke-width": 5, "stroke-linecap": "round" }),
    ], { position: "absolute", right: 32, top: 105 }),
    node("header", "Social card header", row(10, { position: "relative", "justify-content": "space-between" }), [
      node("div", "Journal mark", row(9), [svg("Journal mark shape", 26, 26, [rect(1, 1, 24, 24, { fill: "#ffffff" }, 7), path("M8 14.5l4 4 8-9", { fill: "none", stroke: "#335cff", "stroke-width": 2.5, "stroke-linecap": "round", "stroke-linejoin": "round" })]), node("span", "Journal name", { "font-size": 14, "font-weight": 700, "letter-spacing": "0.05em" }, "NORTHSTAR JOURNAL")]),
      node("span", "Article kicker", { "font-size": 12, "font-weight": 700, color: "#c9d2e3", "letter-spacing": "0.08em" }, copy.kicker),
    ]),
    node("main", "Social card copy", column(20, { position: "relative", width: 620, "margin-top": 92 }), [
      node("h1", "Social card headline", { "font-size": 63, "font-weight": 760, "line-height": locale === "ko" ? 1.28 : 0.99, "letter-spacing": locale === "ko" ? "normal" : "-0.06em", "white-space": "pre-line" }, copy.title),
      node("p", "Social card description", { "font-size": 17, "line-height": 1.45, color: "#d0d5dd", "max-width": 430 }, copy.description),
      node("div", "Social card action", row(10, { "margin-top": 3 }), [node("span", "Read icon", { width: 28, height: 28, "border-radius": 999, background: "#ffffff", color: BLUE, display: "flex", "align-items": "center", "justify-content": "center", "font-size": 14, "font-weight": 750 }, "↗"), node("span", "Read action", { "font-size": 13, "font-weight": 650, color: "#ffffff" }, copy.read)]),
    ]),
    node("footer", "Social card footer", row(10, { position: "absolute", left: 64, right: 64, bottom: 48, "justify-content": "space-between", color: "#c9d2e3" }), [
      node("span", "Article metadata", { "font-size": 12, "font-weight": 650, "letter-spacing": "0.05em" }, copy.meta),
      node("span", "Article index", { "font-size": 12, "font-weight": 700, color: "#ffffff" }, "04 / 12"),
    ]),
  ]);
}

export const TEMPLATES: readonly TemplateDefinition[] = Object.freeze([
  { id: "saas-hero", width: 1440, height: 900, name: { en: "SaaS Landing Hero", ko: "SaaS 랜딩 히어로" } },
  { id: "linear-pricing", width: 1440, height: 900, name: { en: "Linear-style Pricing Table", ko: "Linear 스타일 가격표" } },
  { id: "mobile-onboarding", width: 390, height: 844, name: { en: "Mobile App Onboarding Screen", ko: "모바일 앱 온보딩 화면" } },
  { id: "dashboard-kpi", width: 1440, height: 900, name: { en: "Dashboard KPI Cards", ko: "대시보드 KPI 카드" } },
  { id: "korean-notice", width: 1080, height: 1350, name: { en: "Korean Notice/Event Poster Card", ko: "한국어 공지·이벤트 포스터 카드" } },
  { id: "og-social", width: 1200, height: 630, name: { en: "OG Social Share Card", ko: "OG 소셜 공유 카드" } },
]);

function deepFreeze<T>(value: T): T {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  return value;
}

const BUILDERS: Readonly<Record<string, (locale: TemplateLocale) => LayerTreeInput>> = {
  "saas-hero": saasHero,
  "linear-pricing": pricingTemplate,
  "mobile-onboarding": mobileOnboarding,
  "dashboard-kpi": dashboard,
  "korean-notice": koreanNotice,
  "og-social": socialCard,
};

/** Layer IDs are allocated by the normal insertion path, so a design can be used repeatedly. */
export function templateRoot(id: string, locale: TemplateLocale): LayerTreeInput {
  if (locale !== "en" && locale !== "ko") throw new RangeError(`Unsupported template locale ${String(locale)}`);
  const template = TEMPLATES.find((item) => item.id === id);
  if (!template) throw new RangeError(`Unknown template ${id}`);
  return deepFreeze({ ...BUILDERS[id]!(locale), name: template.name[locale] });
}
