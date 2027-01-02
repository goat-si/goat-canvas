/**
 * The screens that `measure.ts` works on: six 1440x900 screens of a made-up team inbox, as an agent would draw them. They
 * are written as HTML with inline styles and drawn icons, and hold about as much as the real screens that were measured.
 */

const INK = "#15181c";
const MUTED = "#5c636b";
const LINE = "#e2e4e8";
const SOFT = "#f5f6f7";
const ACCENT = "#0b6b45";

/** Icons on a 24 unit grid. Each is a list of shapes, as icon sets ship them. */
const SHAPES = {
  inbox: ['<path d="M4 5.5h16v13H4z"/>', '<path d="M4 13.5h4.5l1.5 2.5h4l1.5-2.5H20"/>'],
  search: ['<circle cx="11" cy="11" r="6.25"/>', '<path d="M15.75 15.75L20 20"/>'],
  people: ['<circle cx="9" cy="8.5" r="3.25"/>', '<path d="M3.5 19c.4-3.2 2.6-5 5.5-5s5.1 1.800 5.500 5"/>', '<path d="M15.500 5.700a3.250 3.250 0 0 1 0 5.600"/>', '<path d="M17 14.400c2 .6 3.200 2.200 3.500 4.600"/>'],
  calendar: ['<rect x="4" y="5.5" width="16" height="14.5" rx="2"/>', '<path d="M4 10h16"/>', '<path d="M8.5 3.500v4"/>', '<path d="M15.500 3.500v4"/>'],
  chart: ['<path d="M4.500 4v15.500H20"/>', '<path d="M8.500 15.500v-4"/>', '<path d="M12.500 15.500v-8"/>', '<path d="M16.500 15.500v-5.500"/>'],
  folder: ['<path d="M3.500 18.500v-13h6l2 2.500h9v10.500z"/>'],
  bell: ['<path d="M6.500 10a5.500 5.500 0 0 1 11 0c0 5 2 6.500 2 6.500h-15s2-1.500 2-6.500"/>', '<path d="M10 19.500a2.200 2.200 0 0 0 4 0"/>'],
  gear: ['<circle cx="12" cy="12" r="3"/>', '<path d="M12 3.500v2.500M12 18v2.500M3.500 12H6M18 12h2.500M6 6l1.800 1.800M16.200 16.200L18 18M18 6l-1.800 1.800M7.800 16.200L6 18"/>'],
  plus: ['<path d="M12 5v14"/>', '<path d="M5 12h14"/>'],
  more: ['<circle cx="6" cy="12" r="1"/>', '<circle cx="12" cy="12" r="1"/>', '<circle cx="18" cy="12" r="1"/>'],
  check: ['<path d="M5 12.500l4.500 4.500L19 7.500"/>'],
  clock: ['<circle cx="12" cy="12" r="8"/>', '<path d="M12 7.500V12l3 2"/>'],
  file: ['<path d="M6 3.500h8l4 4v13H6z"/>', '<path d="M14 3.500v4h4"/>', '<path d="M9 12.500h6"/>', '<path d="M9 16h6"/>'],
  clip: ['<path d="M19 11.500l-7.300 7.300a4.600 4.600 0 0 1-6.500-6.500l7.800-7.800a3 3 0 0 1 4.300 4.300l-7.800 7.800a1.500 1.500 0 0 1-2.100-2.100l7-7"/>'],
  smile: ['<circle cx="12" cy="12" r="8"/>', '<path d="M8.500 14c.9 1.300 2 2 3.500 2s2.600-.7 3.500-2"/>', '<path d="M9.500 9.500h.01"/>', '<path d="M14.500 9.500h.01"/>'],
  send: ['<path d="M12 19V5"/>', '<path d="M6 11l6-6 6 6"/>'],
} as const;
export type IconName = keyof typeof SHAPES;

export const icon = (name: IconName, size = 18, color = "currentColor") =>
  `<svg aria-label="Icon ${name}" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="${color}" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" style="flex-shrink:0;display:block">${SHAPES[name].join("")}</svg>`;
/** The drawing that replaces "Icon bell" on every screen. */
export const NEW_BELL = `<svg aria-label="Icon bell" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="flex-shrink:0;display:block"><path d="M12 3.500c-3.300 0-5.500 2.400-5.500 5.600 0 4.600-2 6.400-2 6.400h15s-2-1.800-2-6.400c0-3.200-2.200-5.600-5.500-5.600z"/><path d="M9.800 18.500c.4 1.200 1.200 1.800 2.200 1.800s1.800-.6 2.200-1.800"/><path d="M12 2v1.500"/></svg>`;

const RAIL: readonly IconName[] = ["inbox", "people", "calendar", "chart", "folder", "bell", "gear"];
export const rail = (active: IconName = "inbox") =>
  `<nav aria-label="Rail" style="width:64px;display:flex;flex-direction:column;align-items:center;gap:8px;padding:16px 0;border-right:1px solid ${LINE};background-color:#ffffff;box-sizing:border-box">${RAIL.map((name) => `<button aria-label="Rail ${name}" style="width:40px;height:40px;display:flex;align-items:center;justify-content:center;border-radius:10px;color:${name === active ? ACCENT : MUTED};background-color:${name === active ? "#e6f2ec" : "#ffffff"};box-sizing:border-box">${icon(name, 20)}</button>`).join("")}</nav>`;

const ROWS: readonly (readonly [string, string, string, IconName])[] = [
  ["Invoice for the March order", "Dana asked for a copy with the new address", "09:41", "file"], ["Delivery moved to Friday", "The carrier could not reach the front desk", "09:12", "clock"],
  ["배송 주소 변경 요청", "새 사무실 주소로 바꿔 주세요", "08:57", "folder"], ["Refund approved", "The money arrives within three working days", "08:30", "check"],
  ["Question about the warranty", "Does it cover the battery as well?", "Tue", "file"], ["Team offsite planning", "Two places are left on the list", "Tue", "people"],
  ["분기 보고서 초안", "표 두 개를 더 넣어야 합니다", "Mon", "chart"], ["Contract renewal", "Please sign before the end of the month", "Mon", "file"],
  ["Broken link on the help page", "The second step leads to an empty page", "Sun", "search"], ["Thank you note", "The new chairs are great", "Sat", "smile"],
];
export const sidebar = (selected = 0) =>
  `<aside aria-label="Sidebar" style="width:300px;display:flex;flex-direction:column;border-right:1px solid ${LINE};background-color:${SOFT};box-sizing:border-box"><div aria-label="Search box" style="display:flex;align-items:center;gap:8px;margin:16px;padding:9px 12px;border:1px solid ${LINE};border-radius:10px;background-color:#ffffff;color:${MUTED};box-sizing:border-box">${icon("search", 16)}<span style="font-size:14px">Search the inbox</span></div>${ROWS.map(([title, note, time, mark], i) => `<div aria-label="Row ${i + 1}" style="display:flex;gap:10px;padding:12px 16px;border-bottom:1px solid ${LINE};background-color:${i === selected ? "#ffffff" : SOFT};color:${MUTED};box-sizing:border-box">${icon(mark, 16)}<div style="flex:1;min-width:0px;display:flex;flex-direction:column;gap:2px"><div style="display:flex;gap:8px"><span aria-label="Row title" style="flex:1;font-size:14px;font-weight:600;color:${INK};overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${title}</span><span aria-label="Row time" style="font-size:12px;font-variant-numeric:tabular-nums">${time}</span></div><p style="font-size:13px;line-height:1.4;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${note}</p></div></div>`).join("")}</aside>`;

const button = (name: IconName) => `<button aria-label="Button ${name}" style="width:32px;height:32px;display:flex;align-items:center;justify-content:center;border-radius:8px;border:1px solid ${LINE};background-color:#ffffff;color:${MUTED};box-sizing:border-box">${icon(name)}</button>`;
export const composer = () =>
  `<div aria-label="Composer" style="margin:0px 24px 24px;border:1px solid ${LINE};border-radius:14px;background-color:#ffffff;display:flex;flex-direction:column;gap:12px;padding:14px;box-sizing:border-box"><p aria-label="Composer hint" style="font-size:15px;color:${MUTED}">Write a reply</p><div aria-label="Composer bar" style="display:flex;align-items:center;gap:8px">${button("plus")}${button("clip")}${button("smile")}${button("calendar")}<span style="flex:1"></span><button aria-label="Send" style="width:36px;height:36px;display:flex;align-items:center;justify-content:center;border-radius:10px;background-color:${ACCENT};color:#ffffff;box-sizing:border-box">${icon("send", 18)}</button></div></div>`;

export interface Screen {
  readonly name: string;
  readonly left: number;
  readonly top: number;
  readonly title: string;
  readonly state: string;
  readonly messages: readonly (readonly [who: string, when: string, body: string])[];
  readonly facts: readonly (readonly [IconName, string, string])[];
  readonly active?: IconName;
}

const message = ([who, when, body]: readonly [string, string, string]) =>
  `<article aria-label="Message" style="display:flex;flex-direction:column;gap:8px;padding:16px 20px;border:1px solid ${LINE};border-radius:12px;background-color:#ffffff;box-sizing:border-box"><div style="display:flex;align-items:center;gap:8px;color:${MUTED}">${icon("people", 16)}<span aria-label="Author" style="flex:1;font-size:14px;font-weight:600;color:${INK}">${who}</span><span aria-label="When" style="font-size:12px">${when}</span>${icon("more", 16)}</div><p aria-label="Body" style="font-size:15px;line-height:1.55;color:${INK}">${body}</p></article>`;
const fact = ([mark, label, value]: readonly [IconName, string, string]) =>
  `<div aria-label="Fact" style="display:flex;align-items:center;gap:10px;padding:10px 0px;border-bottom:1px solid ${LINE};color:${MUTED};box-sizing:border-box">${icon(mark, 16)}<span style="flex:1;font-size:13px">${label}</span><span aria-label="Fact value" style="font-size:13px;font-weight:600;color:${INK}">${value}</span></div>`;

/** The part of a screen that is not shared with the others. */
export const main = (screen: Screen) =>
  `<main aria-label="Main" style="flex:1;min-width:0px;display:flex;flex-direction:column;background-color:${SOFT}"><header aria-label="Head" style="display:flex;align-items:center;gap:10px;height:64px;padding:0px 24px;border-bottom:1px solid ${LINE};background-color:#ffffff;box-sizing:border-box"><h1 aria-label="Title" style="flex:1;font-size:18px;font-weight:650;letter-spacing:-0.01em;color:${INK}">${screen.title}</h1><span aria-label="State" style="font-size:12px;font-weight:600;color:${ACCENT};padding:4px 10px;border:1px solid ${LINE};border-radius:6px;box-sizing:border-box">${screen.state}</span>${button("check")}${button("clock")}${button("more")}</header><section aria-label="Thread" style="flex:1;min-height:0px;overflow:hidden;display:flex;flex-direction:column;gap:12px;padding:20px 24px;box-sizing:border-box">${screen.messages.map(message).join("")}</section>`;
export const details = (screen: Screen) =>
  `<aside aria-label="Details" style="width:280px;padding:20px;border-left:1px solid ${LINE};background-color:#ffffff;display:flex;flex-direction:column;box-sizing:border-box"><h2 style="font-size:14px;font-weight:650;color:${INK};padding-bottom:8px">Details</h2>${screen.facts.map(fact).join("")}</aside>`;

export const root = (screen: Screen, inside: string) =>
  `<div aria-label="${screen.name}" style="left:${screen.left}px;top:${screen.top}px;width:1440px;height:900px;display:flex;background-color:#ffffff;color:${INK};font-family:Inter, system-ui, sans-serif">${inside}</div>`;
export const screenHtml = (screen: Screen) =>
  root(screen, `${rail(screen.active)}${sidebar()}${main(screen)}${composer()}</main>${details(screen)}`);

/** The same markup as agents often write it: only the artboard has a name. */
export const withoutNames = (html: string) => html.replace(/ aria-label="[^"]*"/g, (name, at: number) => (at < 10 ? name : ""));

const FACTS: Screen["facts"] = [["people", "Customer", "Dana Whitfield"], ["calendar", "First order", "12 March"], ["folder", "Orders", "14"], ["clock", "Answer time", "38 min"], ["file", "Language", "English"]];
const TALK: Screen["messages"] = [
  ["Dana Whitfield", "09:41", "Could you send the invoice again with our new address? The accountant needs it before Friday."],
  ["Support", "09:52", "Of course. I have changed the address and attached the new file. The old one is no longer valid."],
  ["Dana Whitfield", "09:58", "That was quick, thank you. One more thing: can the next orders use this address as well?"],
  ["Support", "10:04", "Yes. It is now the default for your account. You can change it at any time under Settings."],
];
export const SCREENS: readonly Screen[] = [
  ["Inbox", "Invoice for the March order", "Open"], ["Inbox, waiting", "Delivery moved to Friday", "Waiting"], ["Inbox, solved", "Refund approved", "Solved"],
  ["Inbox, late", "Question about the warranty", "Late"], ["Inbox, team", "Team offsite planning", "Shared"], ["Inbox, report", "Quarterly report draft", "Draft"],
].map(([name, title, state], i) => ({ name: name!, title: title!, state: state!, left: (i % 3) * 1520, top: Math.floor(i / 3) * 980, messages: TALK, facts: FACTS }));

/** The screen that the fourth task builds from nothing. */
export const NEW_SCREEN: Screen = {
  name: "Inbox, people", left: 0, top: 1960, title: "Who answers this week", state: "Plan", active: "people",
  messages: [["Mina Sohn", "Mon", "I take Monday and Tuesday. Wednesday morning is also fine if somebody covers the phone."], ["Aron Beck", "Mon", "Then I take Thursday and Friday. Please leave a note in every open thread."]],
  facts: [["people", "On duty", "2"], ["clock", "Open threads", "31"], ["bell", "Late", "4"]],
};
