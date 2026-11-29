"use strict";
function icon(name){
  const paths={clock:"M12 3a9 9 0 1 0 0 18 9 9 0 1 0 0-18z M12 7v5l3 2",archive:"M3 4h18v5H3z M5 9v11h14V9m-10 4h6",restore:"M4 10a8 8 0 1 1 1 8M4 4v6h6",rail:"M3 5h18v14H3z M9 5v14",folder:"M3 7V5h6l2 2h10v12H3z",chev:"m9 5 7 7-7 7",plus:"M12 4v16M4 12h16",new:"M4 7v13h13 M10 15l1-4L19 3l3 3-8 8z",chat:"M3 5h18v12H9l-6 4z",board:"M3 5h18v14H3z M9 5v14m6-14v14",more:"M5 12h.1m6.9 0h.1m6.9 0h.1",target:"M4 3l5 16 3-6 6-3z",send:"M12 20V5m-6 6 6-6 6 6",close:"m6 6 12 12M6 18 18 6",spark:"m12 3 2.2 6.8L21 12l-6.8 2.2L12 21l-2.2-6.8L3 12l6.8-2.2z",eye:"M2 12q10-14 20 0-10 14-20 0z M15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0z",user:"M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8z M4 20a8 6 0 0 1 16 0z",file:"M5 3h9l5 5v13H5z M14 3v6h5",link:"m8 14 7-7 M10 7l2-2a5 5 0 0 1 7 7l-3 3m-2 2-2 2a5 5 0 0 1-7-7l3-3",inbox:"M3 14l3-8h12l3 8v5H3z M3 14h5l2 2h4l2-2h5",activity:"M2 12h5l3-7 4 14 3-7h5",theme:"M20 15A8 8 0 0 1 9 4a8 8 0 1 0 11 11z",back:"M20 12H4m6-6-6 6 6 6",box:"M3 5h18v14H3z M3 9h18",tick:"m4 12 5 5L20 6"};
  return `<svg class="i" aria-hidden="true" viewBox="0 0 24 24"><path d="${paths[name]}"/></svg>`;
}

function escapeHtml(value){return String(value).replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));}

function previewStyle(){return `
*{box-sizing:border-box}html{color-scheme:light}body{margin:0;background:#f4f6fa;color:#162744;font:14px/1.46 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}
header{padding:12px clamp(15px,4vw,40px);display:flex;align-items:center;gap:10px;background:#192f51;color:#fff}
header .mark{display:grid;place-items:center;background:#e6efff;color:#1d4380;border-radius:6px;width:25px;height:25px;font:800 14px/1 sans-serif}header strong{font-size:15px;letter-spacing:-.04em}header small{color:#c4cee0;margin-left:auto;font-size:10px}
main{max-width:1120px;margin:auto;padding:clamp(16px,4vw,38px)}nav{color:#637494;font-size:11px;margin:0 0 18px}.hero{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin:0 0 5px}
h1,h2,h3,p{margin:0}h1{font-size:clamp(24px,5.2vw,43px);line-height:1.06;letter-spacing:-.052em;font-weight:650}
.badge{padding:3px 7px;border:1px solid #cadbd4;border-radius:99px;background:#e7f2ec;color:#35604c;font-size:10px;white-space:nowrap}
.desc,.fine{color:#62728d;font-size:12px}.metrics{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));margin:21px 0 16px;border:1px solid #d9e0e9;border-radius:10px;background:white}
.metric{padding:clamp(9px,2.7vw,24px);min-width:0;position:relative}.metric+.metric{border-left:1px solid #e2e7ef}.metric b{display:block;color:#51647d;font-size:11px;line-height:1.25;font-weight:570}.sum{display:block;margin:10px 0 3px;font-weight:630;font-size:clamp(18px,3.4vw,32px);line-height:1;letter-spacing:-.055em;font-variant-numeric:tabular-nums;white-space:nowrap}
.metric:nth-child(2) .sum{color:#276b54}.metric small{font-size:10px;color:#62728d}
.panel{background:white;border:1px solid #d9e0e9;border-radius:10px;margin:13px 0;overflow:hidden}
.pad{padding:clamp(12px,2.7vw,24px)}h2{font-size:clamp(15px,2.5vw,20px);letter-spacing:-.035em;margin:0 0 4px}h3{font-size:12px}
.bar{display:flex;height:12px;gap:3px;margin:20px 0 13px;border-radius:4px;overflow:hidden}.bar i:nth-child(1){width:60%;background:#405d9a}.bar i:nth-child(2){width:40%;background:#80a6c7}
.legend{display:flex;gap:8px 18px;flex-wrap:wrap;color:#50627b;font-size:11px}.legend i{display:inline-block;width:7px;height:7px;border-radius:2px;margin-right:5px;background:#405d9a}.legend span+span i{background:#80a6c7}
.row{display:grid;grid-template-columns:1.4fr 1fr .9fr;align-items:center;gap:8px;padding:11px clamp(10px,2.7vw,24px);border-top:1px solid #e2e7ef;font-size:12px}.row b{font-weight:580}.row small{display:block;color:#62728d;font-size:10px}.row span:nth-child(2){font-variant-numeric:tabular-nums}.row em{font-style:normal;color:#35604c;font-size:11px}
.cap{background:#f6f8fb;color:#64738a;font-size:10px}.filter{display:flex;align-items:center;gap:8px;font-size:11px;padding-top:10px}.filter select{border:1px solid #cbd6e6;border-radius:5px;background:#fff;color:#233554;padding:5px}
.annotate [data-part]{cursor:crosshair!important}.annotate [data-part]:hover,.annotate [data-part]:focus-visible,[data-part].picked{outline:2px solid #4475e0;outline-offset:-2px;background-color:#edf3ff;position:relative;z-index:1;border-radius:4px}
.annotate [data-part]:focus-visible{outline-width:3px}.selected-label{display:inline-block;color:#3261b5;font-weight:600}
@media(max-width:465px){.metrics{grid-template-columns:1fr}.metric{display:grid;grid-template-columns:1fr auto;gap:4px;align-items:center}.metric+.metric{border-left:0;border-top:1px solid #e2e7ef}.sum{margin:0}.metric small{grid-column:1/-1}.row{font-size:11px}.desc{font-size:11px}}
`;}

function makeFiles(view){
 const esc=escapeHtml;
 const part=(id,label)=>`data-part="${id}" data-label="${esc(label)}"`;
 const money=n=>view.compact?`${n/1000} тыс. ₽`:`${new Intl.NumberFormat("ru-RU").format(n)} ₽`;
 const metric=(id,sum,sub)=>`<div class="metric" ${part(id,view.labels[id])}><b>${esc(view.labels[id])}</b><span class="sum">${money(sum)}</span><small>${sub}</small></div>`;
 const sourceRows=[["sub","Государственная субсидия","ГЗ-2026/075",123000],["contract","Договор НИОКР","ДОГ-2026/114",82000]];
 const table=sourceRows.map(([id,name,ref,value])=>`<div class="row" data-source="${id}"><b>${name}<small>${ref}</small></b><span>${money(value)}</span><em>Зафиксирован</em></div>`).join("");
 const html=`<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'"><link rel="stylesheet" href="period.css"><title>Расчётный период · СтимВыплата</title></head><body>
<header><span class="mark">С</span><strong>СтимВыплата</strong><small>Рабочее место расчётчика</small></header>
<main><nav>Расчётные периоды &nbsp; / &nbsp; Октябрь 2026</nav>
<div class="hero"><h1 ${part("title",view.labels.title)}>${esc(view.labels.title)}</h1><span class="badge">Период закрыт</span></div><p class="desc">Стимулирующие выплаты · 22 рабочих дня</p>
<div class="metrics">${metric("limit",350000,"Утверждено на месяц")}${metric("actual",205000,"2 приказа за период")}${metric("available",145000,"Доступно к распределению")}</div>
<section class="panel pad" ${part("chart",view.labels.chart)}><h2>${esc(view.labels.chart)}</h2><p class="fine">Доля каждого источника в сумме по приказам</p><div class="bar" aria-label="Субсидия 60%, договор 40%"><i></i><i></i></div><div class="legend"><span><i></i>Субсидия · 60%</span><span><i></i>Договор · 40%</span></div></section>
<section class="panel"><div class="pad" ${part("sources",view.labels.sources)}><h2>${esc(view.labels.sources)}</h2><p class="fine">Приказы и суммы за выбранный месяц</p>${view.filter?'<label class="filter">Источник <select id="filter"><option value="all">Все источники</option><option value="sub">Субсидия</option><option value="contract">Договор</option></select></label>':""}</div>
<div class="row cap"><span>Источник</span><span>По приказам</span><span>Статус</span></div>${table}</section></main></body></html>`;
 return {"index.html":html,"period.css":previewStyle()};
}


function studio(){
 const $=id=>document.getElementById(id);
 const esc=escapeHtml;
 const uid=()=>crypto.randomUUID();
 const clock=()=>new Date().toLocaleTimeString("ru-RU",{hour:"2-digit",minute:"2-digit"});
 const btn=(id,label,g,cls="btn")=>`<button type="button" class="${cls}" data-action="${id}">${icon(g)}${esc(label)}</button>`;
 const bicon=(id,label,g)=>`<button type="button" class="icon" data-action="${id}" aria-label="${esc(label)}" title="${esc(label)}">${icon(g)}</button>`;
 const initialView={compact:false,filter:false,labels:{title:"Октябрь 2026",limit:"Лимит периода",actual:"Факт по приказам",available:"Остаток лимита",chart:"Распределение выплат",sources:"Источники финансирования"}};
 const projects={
   pay:{name:"Стимулирующие выплаты",abbr:"СВ",purpose:"Рабочее место расчётчика. В конце месяца он сверяет лимит, суммы по приказам и источники финансирования.",context:["Регламент расчётного периода","Требования к экрану периода"]},
   club:{name:"Книжный клуб",abbr:"КК",purpose:"Команда книжного клуба готовит ежемесячные встречи и приглашения для читателей.",context:["Портрет читателя","План ближайшей встречи"]},
   maister:{name:"MAIster",abbr:"МАИ",purpose:"Команда обсуждает рабочее пространство для владельца продукта и передачу решений в разработку.",context:["Продуктовое видение","Сценарии владельца продукта"]}
 };
 const msg=(role,text,time,extra={})=>({role,text,time,...extra});
 const chat=(id,p,title,messages=[],versions=[])=>({id,p,title,messages,versions,draft:"",note:null});
 const first=chat("period","pay","Экран расчётного периода",[
   msg("human","Хочу одним взглядом понять, сколько начислено за месяц и сколько осталось. Покажи экран для расчётчика.","10:12"),
   msg("agent","Собрал экран октября. Сверху — лимит, сумма по приказам и остаток. Ниже видно, из каких источников сложились выплаты.","10:14",{rev:1,steps:["Прочитал требования к периоду","Загрузил навык проектирования интерфейса","Собрал HTML и проверил превью"]})
 ],[initialView]);
 const seed={chats:[first,chat("import","pay","Разбор ошибок импорта",[msg("human","Что показать, если входной файл содержит ошибки?","Вчера"),msg("agent","Предлагаю показать номер строки, проблемное поле и пример исправления. Корректные строки останутся в предварительном просмотре.","Вчера")]),chat("orders","pay","Письмо о закрытии периода",[msg("agent","Кому нужно сообщить о закрытии периода и какие цифры приложить?","Вчера")]),chat("books","club","Приглашение на встречу",[msg("agent","Кого приглашаем на первую встречу и какую книгу будем обсуждать?","Вчера")]),chat("ux","maister","Первый сеанс владельца продукта",[msg("agent","Какое решение владелец продукта должен принять в конце первой беседы?","Вчера")])],
   tasks:[{id:"СВ-18",p:"pay",title:"Сверить суммы по источникам",status:"В работе",chat:"period",materials:[]},{id:"СВ-21",p:"pay",title:"Описать ошибки исходного файла",status:"Бэклог",chat:"import",materials:[]},{id:"КК-7",p:"club",title:"Подготовить приглашение",status:"Бэклог",chat:"books",materials:[]}],selected:"period",mode:"business",theme:"dark",width:280,folded:{club:true,maister:true}};
 const taskOrigins=Object.fromEntries(seed.tasks.map(t=>[t.chat,t.id]));
 const taskOf=c=>c.taskId??taskOrigins[c.id];
 const archiveKey="maister-business-studio-personal-archive";
 const readArchive=()=>new Set(JSON.parse(localStorage.getItem(archiveKey)??"[]"));
 let archived=readArchive();
 const hasContent=c=>Boolean(c.messages.length||c.draft.trim()||c.note);
 const storageKey="maister-business-studio-1";
 let store=JSON.parse(localStorage.getItem(storageKey)??"null")??seed;
 const locator=new URLSearchParams(location.hash.slice(1));
 const run=locator.get("run");
 let followLatest=!locator.has("artifact");
 let shared=null, revision=0, editing=false, previewOpen=false, hiddenRail=false, navOpen=false, toastTimer=0;
 const owner=()=>!run;
 const work=createProjectWork({
   projects,currentProject:()=>active().p,projectTasks:p=>store.tasks.filter(t=>t.p===p),
   openNavigation:p=>{
     if(work.isChat()&&active().p!==p){
       const next=store.chats.find(c=>c.p===p&&!archived.has(c.id)&&hasContent(c));
       if(next)choose(next.id);else startIn(p);
       return;
     }
     store.folded[p]=false;navOpen=false;chrome();rail();
   }
 });
 const active=()=>owner()?store.chats.find(c=>c.id===store.selected):shared;
 const save=()=>localStorage.setItem(storageKey,JSON.stringify(store));
 const latest=c=>c.versions.length;
 function notify(t){clearTimeout(toastTimer);$("toast").textContent=t;toastTimer=setTimeout(()=>$("toast").textContent="",4500);}
 function setWidth(w){store.width=Math.max(170,Math.min(350,w));document.body.style.setProperty("--rail",store.width+"px");$("split").setAttribute("aria-valuenow",String(store.width));}
 function chrome(){
   document.documentElement.classList.toggle("dark",store.theme==="dark");document.body.classList.toggle("reader",!owner());document.body.classList.toggle("rail-off",hiddenRail);document.body.classList.toggle("nav-open",navOpen);
   setWidth(store.width);$("navbtn").innerHTML=icon("rail");$("navbtn").setAttribute("aria-label",navOpen||(!hiddenRail&&!matchMedia("(max-width:640px)").matches)?"Свернуть список проектов":"Открыть список проектов");
   document.querySelectorAll("[data-mode]").forEach(e=>e.setAttribute("aria-pressed",String(e.dataset.mode===store.mode)));
   document.querySelector('[data-action="theme"]').innerHTML=icon("theme");$("archive-nav").innerHTML=icon("archive")+"Архив бесед";
   document.querySelectorAll(".primarynav a").forEach((e,i)=>e.innerHTML=icon(i?"activity":"inbox")+(i?"Активность":"Инбокс"));
 }
 function rail(){
   $("tree").innerHTML=Object.entries(projects).map(([p,project])=>{
     const opened=!store.folded[p];
     const list=store.chats.filter(c=>c.p===p&&!archived.has(c.id)&&hasContent(c)).map(c=>{
       const task=store.tasks.find(t=>t.id===taskOf(c));
       const title=c.messages.length?c.title:(c.draft.trim()||"Черновик");
       const chip=task?`<button type="button" class="key task-chip" data-task="${esc(task.id)}" aria-label="Открыть задачу ${esc(task.id)}" title="${esc(task.title)}">${esc(task.id)}</button>`:"";
       const selected=c.id===store.selected&&work.isChat();
       return `<div class="tree-line ${selected?"chosen":""}"><button class="tree-select" data-chat="${esc(c.id)}" aria-current="${selected}" title="${esc(title)}"><span class="tree-title">${esc(title)}</span></button>${chip}</div>`;
     }).join("");
     const label=esc("Новая беседа в проекте «"+project.name+"»");
     return `<div class="pgroup"><div class="project-line"><button class="folder" title="${esc(project.name)}" data-folder="${p}" aria-expanded="${opened}">${icon("chev")}${icon("folder")}<span class="cut">${esc(project.name)}</span></button><button class="project-add" data-new-in="${p}" aria-label="${label}" title="${label}">${icon("plus")}</button></div>${opened?list+work.railFor(p):""}</div>`;
   }).join("");
 }
 function startIn(project,taskId){
   let c=store.chats.find(item=>item.p===project&&taskOf(item)===taskId&&!item.messages.length&&!hasContent(item)&&!archived.has(item.id));
   if(!c){c=chat(uid(),project,"Новая беседа");if(taskId)c.taskId=taskId;store.chats.unshift(c);}
   choose(c.id);$("draft").focus();
 }
 function showArchive(){
   const groups=Object.entries(projects).map(([p,project])=>{
     const list=store.chats.filter(c=>c.p===p&&archived.has(c.id));
     if(!list.length)return "";
     return `<section class="archive-group"><h3>${icon("folder")}${esc(project.name)}</h3>${list.map(c=>{
       const title=c.messages.length?c.title:c.draft.trim()||"Черновик";
       return `<div class="archive-row"><button type="button" class="archive-open" data-open-archived="${esc(c.id)}" title="${esc(title)}">${esc(title)}</button><button type="button" class="tool" data-restore="${esc(c.id)}" aria-label="Восстановить беседу «${esc(title)}»">${icon("restore")}Восстановить</button></div>`;
     }).join("")}</section>`;
   }).join("");
   modal("Архив бесед",groups||'<p>Здесь появятся беседы, которые вы уберёте из списка проектов.</p>');
 }
 function archiveCurrent(){
   const c=active();
   archived=readArchive();archived.add(c.id);
   localStorage.setItem(archiveKey,JSON.stringify([...archived]));
   const next=store.chats.find(item=>item.p===c.p&&!archived.has(item.id)&&hasContent(item));
   if(next){choose(next.id);$("draft").focus();}else startIn(c.p);
   notify("Беседа в архиве. ");
   const undo=document.createElement("button");undo.type="button";undo.dataset.restore=c.id;undo.textContent="Отменить";$("toast").append(undo);
 }
 function restoreChat(id){
   archived=readArchive();archived.delete(id);
   localStorage.setItem(archiveKey,JSON.stringify([...archived]));
   if($("modal").open)$("modal").close();
   choose(id);$("draft").focus();notify("Беседа снова в проекте.");
 }
 function heading(){
   const c=active();
   $("title").textContent=c.title;
   const task=owner()?taskOf(c):null;
   $("crumb").innerHTML=icon("folder")+esc(projects[c.p].name)+(task?`<button class="key" data-task="${esc(task)}" title="Открыть задачу">${esc(task)}</button>`:"")+(!owner()?" · Просмотр запуска":archived.has(c.id)?" · Архив бесед":"");
   $("actions").innerHTML=owner()?(c.messages.length?btn("share","Поделиться","link","btn share-button"):"")+(c.messages.length?btn("to-task","В задачу","board","btn primary"):""):"";
   sessionFooter(c);
   const archiveAction=owner()&&hasContent(c)&&!archived.has(c.id)?btn("archive","В архив","archive","tool"):"";
   $("chathead").innerHTML=`<span class="ptitle">${icon("chat")}Беседа</span><div class="flex">${archiveAction}${latest(c)?btn("open-preview","Макет","eye","tool"):""}</div>`;
 }
 function sessionFooter(c){
   const session=conversationRuntime(c),usage=session.usage;
   const format=new Intl.NumberFormat("ru-RU");
   const percent=usage?Math.floor(1000*usage.used/usage.size)/10:null;
   const pct=usage?format.format(percent)+"%":"Нет данных";
   const band=percent>=85?"high":percent>=60?"medium":"normal";
   const value=usage?`role="meter" aria-label="Заполнение контекстного окна" aria-valuemin="0" aria-valuemax="${usage.size}" aria-valuenow="${usage.used}" aria-valuetext="${pct}"`:"";
   $("chat-meta").innerHTML=`<button type="button" class="session-label" data-action="runner-info" aria-label="Параметры раннера ${esc(session.runner)}"><small>${session.started?"Раннер":"Раннер проекта"}</small><b>${esc(session.runner)}</b></button><div class="meter-line"><small>Контекст</small><span class="ctx-track ${band}" ${value}>${usage?`<i style="width:${Math.min(100,percent)}%"></i>`:""}</span><button type="button" data-action="context-usage" aria-label="Контекстное окно: ${pct}">${pct}</button>${usage?.compacting?'<span class="compacting">Идёт сжатие</span>':""}</div>`;
 }
 function sessionDetails(c){
   const s=conversationRuntime(c);
   modal("Параметры раннера",`<p>${esc(c.title)}</p><dl class="session-dl"><dt>Раннер${s.started?"":" проекта"}</dt><dd>${esc(s.runner)}</dd><dt>Модель</dt><dd>${esc(s.model)}</dd><dt>Усилие рассуждения</dt><dd>${esc(s.effort)}</dd></dl>${owner()?'<p class="sm">Предложение для следующей версии: выбирать раннер, модель и усилие для следующего запуска в этой же беседе.</p>':""}`);
 }
 function contextDetails(c){
   const u=conversationRuntime(c).usage,f=new Intl.NumberFormat("ru-RU");
   modal("Контекстное окно",u?`<p><b>${f.format(u.used)} из ${f.format(u.size)}</b> токенов занято.</p><p class="sm">Данные текущей сессии · ${esc(u.time)}</p>${u.compacting?"<p>Идёт сжатие контекста.</p>":""}`:"<p>Раннер ещё не сообщил размер окна и число использованных токенов.</p>");
 }
 function history(scroll=false){
   const c=active();
   $("history").innerHTML=`<div class="thread">${c.messages.map(m=>`<article class="turn ${m.role==="human"?"human":""}"><div class="who">${icon(m.role==="human"?"user":"spark")}<b>${m.role==="human"?(owner()?"Вы":"Автор"):"MAIster"}</b> <time>${esc(m.time)}</time></div>${m.target?`<span class="anchor-chip">${icon("target")}${esc(m.target.label)} · v${m.target.rev}</span>`:""}<p>${esc(m.text)}</p>${m.steps?.length?`<details class="trace" ${store.mode==="engineering"&&owner()?"open":""}><summary>Ход работы · ${m.steps.length} шага</summary><ul>${m.steps.map(s=>`<li>${esc(s)}</li>`).join("")}</ul></details>`:""}${m.rev?`<button class="file" data-rev="${m.rev}">${icon("box")}Экран периода <span class="version">v${m.rev} ↗</span></button>`:""}</article>`).join("")||'<p class="empty">Что обсудим в этом проекте?</p>'}</div>`;
   if(scroll)$("history").scrollTop=$("history").scrollHeight;
 }
 const ideas=c=>{
   if(c.p==="pay"&&latest(c)){const v=c.versions.at(-1);return [!v.filter&&"Добавить фильтр по источнику",!v.compact&&"Показывать суммы в тысячах"].filter(Boolean);}
   if(c.p==="pay")return ["Собрать экран периода","Уточнить критерии готовности"];
   return c.p==="club"?["Предложить текст приглашения","Уточнить критерии готовности"]:["Сформулировать сценарий PO","Уточнить критерии готовности"];
 };
 function composer(){
   const c=active();
   if(!owner()){$("compose").innerHTML='<div class="reader-note">Только просмотр · Новые ответы появляются здесь автоматически.</div>';return;}
   if(archived.has(c.id)){$("compose").innerHTML=`<div class="reader-note flex between">Беседа в личном архиве.<button type="button" class="btn" data-restore="${esc(c.id)}">Восстановить</button></div>`;return;}
   const opts=ideas(c);
   $("compose").innerHTML=`${opts.length?`<div class="suggestions" aria-label="Предложения ИИ">${opts.map(x=>`<button class="suggest" data-idea="${esc(x)}">${icon("spark")}${esc(x)}</button>`).join("")}</div>`:""}<form id="entry" class="write">${c.note?`<button class="anchor-chip" type="button" data-action="resume-note">${icon("target")}Черновик · ${esc(c.note.label)}</button>`:""}<textarea id="draft" aria-label="Сообщение" placeholder="Обсудите идею или попросите правку…"></textarea><div class="flex between">${btn("context","Контекст проекта","folder","context")}<button class="icon send" type="submit" aria-label="Отправить сообщение">${icon("send")}</button></div></form>`;
   $("draft").value=c.draft;document.querySelector(".send").disabled=!c.draft.trim();
 }
 function splitView(){
   $("panes").classList.toggle("solo",!previewOpen||!latest(active()));$("panes").classList.toggle("show-preview",previewOpen);
 }
 function preview(){
   const c=active();splitView();
   if(!previewOpen||!latest(c)){$("canvas").replaceChildren();$("previewhead").replaceChildren();return;}
   const v=c.versions[revision-1], files=makeFiles(v);
   const choices=c.versions.map((_,i)=>`<option value="${i+1}" ${i+1===revision?"selected":""}>v${i+1}</option>`).join("");
   $("previewhead").innerHTML=`<span class="ptitle">${bicon("return-chat","Закрыть превью","close")}${icon("eye")}Превью</span><div class="flex">${bicon("files","Файлы результата","file")}<select aria-label="Версия макета" id="revisions">${choices}</select>${owner()&&!archived.has(c.id)?`<button data-action="edit" class="tool" aria-pressed="${editing}">${icon(editing?"close":"target")}${editing?"Завершить":"Указать на экране"}</button>`:""}</div>`;
   $("canvas").innerHTML=(editing?'<div class="canvas-tip">Выберите элемент, к которому хотите оставить замечание.</div>':"")+'<iframe sandbox="allow-same-origin" title="Макет расчётного периода"></iframe>';
   const frame=$("canvas").querySelector("iframe");
   frame.onload=()=>{
     const doc=frame.contentDocument;
     if(!doc?.querySelector("[data-part]"))return;
     doc.body.classList.toggle("annotate",editing);
     doc.querySelector("#filter")?.addEventListener("change",e=>doc.querySelectorAll("[data-source]").forEach(row=>row.hidden=e.target.value!=="all"&&row.dataset.source!==e.target.value));
     if(!editing)return;
     const components=doc.querySelectorAll("[data-part]");
     components.forEach(node=>{node.tabIndex=0;node.setAttribute("role","button");node.setAttribute("aria-label","Комментировать: "+node.dataset.label);});
     function pick(e){
       const node=e.target.closest("[data-part]");if(!node)return;e.preventDefault();
       const note=c.note;
       if(note&&(note.id!==node.dataset.part||note.rev!==revision)&&note.text.trim()){notify("Сначала отправьте открытый комментарий или удалите его.");return;}
       c.note={id:node.dataset.part,label:node.dataset.label,rev:revision,text:note?.id===node.dataset.part&&note.rev===revision?note.text:""};save();composer();showNote(frame,node);
     }
     doc.addEventListener("click",pick);
     doc.addEventListener("keydown",e=>{if(e.key==="Enter"||e.key===" "){pick(e);}if(e.key==="Escape"){editing=false;preview();document.querySelector('[data-action="edit"]').focus();}});
     if(c.note&&c.note.rev===revision){const selected=[...components].find(n=>n.dataset.part===c.note.id);if(selected)showNote(frame,selected);}
   };
   frame.srcdoc=files["index.html"].replace('<link rel="stylesheet" href="period.css">',()=>`<style>${files["period.css"]}\n[hidden]{display:none!important}</style>`);
 }
 function showNote(frame,node){
   const c=active();const note=c.note;
   $("note-pop")?.remove();frame.contentDocument.querySelectorAll(".picked").forEach(n=>n.classList.remove("picked"));node.classList.add("picked");
   const pop=document.createElement("form");pop.id="note-pop";pop.className="popnote";
   pop.innerHTML=`<div class="flex between"><label for="comment">${icon("target")} ${esc(note.label)}</label>${bicon("cancel-note","Удалить черновик замечания","close")}</div><textarea id="comment" placeholder="Что изменить в этом элементе?" aria-label="Комментарий к элементу"></textarea><button type="button" class="example" data-action="example">Подставить пример правки</button><div class="flex between"><small class="sm">К макету v${revision}</small><button id="sendnote" class="btn primary" type="submit">${icon("send")}На доработку</button></div>`;
   $("canvas").append(pop);$("comment").value=note.text;$("sendnote").disabled=!note.text.trim();
   const place=()=>{if(!pop.isConnected)return;const region=$("canvas").getBoundingClientRect(),box=node.getBoundingClientRect(),f=frame.getBoundingClientRect();
     pop.style.left=Math.max(6,Math.min(region.width-pop.offsetWidth-6,f.left-region.left+box.left))+"px";
     const below=f.top-region.top+box.bottom+5;const above=f.top-region.top+box.top-pop.offsetHeight-5;
     pop.style.top=Math.max(5,Math.min(region.height-pop.offsetHeight-5,below+pop.offsetHeight<=region.height?below:above))+"px";};
   frame.contentWindow.onscroll=place;place();$("comment").focus();
 }
 function render(scroll=false){chrome();if(owner())rail();heading();history(scroll);composer();preview();if(owner())work.show();}
 function choose(id){
   store.selected=id;const c=active();work.backToChat(c.p);store.folded[c.p]=false;navOpen=false;revision=latest(c);editing=false;previewOpen=false;save();render(true);
 }
 function rename(text){
   const m=text.match(/(?:назови|переименуй(?:\s+.+?)?\s+в|замени\s+(?:название|заголовок)\s+на)\s+[«"„“]?(.+?)[»"“”!.]*$/iu);
   return m?.[1]?.trim().slice(0,90);
 }
 function respond(text,note){
   const c=active(), base=note?.rev||latest(c);
   const view=base?structuredClone(c.versions[base-1]):structuredClone(initialView);
   const title=note?rename(text):null;
   let answer="", changed=false;
   if(note&&title){view.labels[note.id]=title;answer=`Обновил подпись на «${title}».`;changed=true;}
   else if(c.p==="pay"&&/тысяч/iu.test(text)){view.compact=true;answer="Перевёл суммы в тысячи рублей. Единица измерения указана у каждого значения.";changed=true;}
   else if(c.p==="pay"&&/фильтр/iu.test(text)){view.filter=true;answer="Добавил фильтр над списком источников. Выберите «Субсидия» или «Договор» в превью.";changed=true;}
   else if(c.p==="pay"&&text==="Собрать экран периода"){answer="Собрал экран расчётного периода за октябрь.";changed=true;}
   else if(note){answer=`Замечание к элементу «${note.label}» записано для доработки. Его можно передать исполнителю вместе с макетом v${note.rev}.`;}
   else if(text==="Уточнить критерии готовности"){answer=c.p==="pay"?"Предлагаю проверить три вещи: сумма по приказам сходится с реестром, остаток считается от лимита, у каждой суммы виден источник.":"Предлагаю зафиксировать адресата, ожидаемый результат и пример, по которому его можно принять.";}
   else if(text==="Предложить текст приглашения"){answer="В субботу обсудим книгу месяца. Приходите с любимой цитатой и вопросом, который хотели бы задать автору.";}
   else if(text==="Сформулировать сценарий PO"){answer="Владелец продукта открывает беседу проекта, показывает на спорный элемент экрана и передаёт согласованную версию команде.";}
   else{answer="Сообщение сохранено в обсуждении. В этом макете готовые варианты правок доступны рядом с полем ввода.";}
   c.messages.push(msg("human",text,clock(),note?{target:{id:note.id,label:note.label,rev:note.rev}}:{}));
   if(changed){c.versions.push(view);revision=latest(c);}
   c.messages.push(msg("agent",answer,clock(),changed?{rev:revision,steps:["Прочитал контекст проекта","Обновил компонент","Проверил экран"]}:{}));
   if(c.title==="Новая беседа")c.title=text.slice(0,65);
   if(note)c.note=null;else c.draft="";
   editing=false;save();render(true);
 }
 function modal(title,body){
   const d=$("modal");d.innerHTML=`<div class="flex between"><h2 id="dialog-title">${esc(title)}</h2>${bicon("dismiss","Закрыть","close")}</div>${body}`;
   if(!d.open)d.showModal();
 }
 function projectContext(){const p=projects[active().p];modal("Контекст проекта",`<p><b>${esc(p.name)}</b></p><p>${esc(p.purpose)}</p><p class="sm">Материалы в контексте беседы</p>${p.context.map(v=>`<div class="status-line">${icon("file")}${esc(v)}</div>`).join("")}<div class="flex dialogfoot">${btn("board","Доска проекта","board")}</div>`);}
 function taskForm(){
   const c=active();const projectTasks=store.tasks.filter(t=>t.p===c.p&&t.status==="Бэклог");
   modal("В задачу на доске",`<p class="sm">${esc(projects[c.p].name)} · Доска проекта</p><form id="task-form"><label class="field"><span>Задача</span><select id="dest"><option value="">Создать новую в бэклоге</option>${projectTasks.map(t=>`<option value="${esc(t.id)}">${esc(t.id+" · "+t.title)}</option>`).join("")}</select></label><label class="field" id="titlefield"><span>Название</span><input required maxlength="140" type="text" id="task-title" value="${esc(c.title)}"></label><fieldset><legend>Что передать</legend><label><input type="checkbox" id="with-chat" checked>Обсуждение · ${c.messages.length} сообщ.</label>${latest(c)?`<label><input type="checkbox" id="with-view" checked>Макет v${revision} и его файлы</label>`:""}</fieldset><div class="flex dialogfoot"><button class="btn primary" id="make-task" type="submit">Создать задачу</button></div></form>`);
 }
 function createTask(){
   const c=active(), dest=$("dest").value, copyChat=$("with-chat").checked, copyView=$("with-view")?.checked;
   if(!copyChat&&!copyView)return;
   let t=store.tasks.find(x=>x.id===dest);
   if(!t){const n=1+Math.max(0,...store.tasks.filter(t=>t.p===c.p).map(t=>Number(t.id.split("-").pop())));t={id:projects[c.p].abbr+"-"+n,p:c.p,title:$("task-title").value.trim(),status:"Бэклог",materials:[]};if(!t.title){$("task-title").focus();return;}store.tasks.push(t);}
   const record={source:c.id,title:c.title,msgs:copyChat?structuredClone(c.messages):[],rev:copyView?revision:0,files:copyView?makeFiles(c.versions[revision-1]):null};
   t.materials.push(record);save();rail();taskDetail(t.id,true);
 }
 function taskDetail(id,created=false){
   const t=store.tasks.find(x=>x.id===id);
   modal(t.title,`<p class="label"><span class="key">${esc(t.id)}</span>${esc(projects[t.p].name)} · ${esc(t.status)}</p>${created?'<p class="receipt">Материалы добавлены в задачу на демо-доске.</p>':""}${t.materials.map(m=>`<div class="field"><b>${esc(m.title)}</b>${m.msgs.length?`<details class="trace"><summary>Обсуждение · ${m.msgs.length} сообщ.</summary>${m.msgs.map(x=>`<p>${x.target?`<span class="anchor-chip">${esc(x.target.label)} · v${x.target.rev}</span><br>`:""}${esc(x.text)}</p>`).join("")}</details>`:""}${m.rev?`<button class="taskcard" data-attached="${t.materials.indexOf(m)}" data-in="${esc(id)}">${icon("eye")}Открыть переданный макет v${m.rev}</button>`:""}</div>`).join("")} ${work.taskExecution(id)}<div class="flex dialogfoot"><button class="btn" data-start-task="${esc(t.id)}">${icon("new")}Беседа по задаче</button><button type="button" class="btn" data-board-project="${esc(t.p)}">${icon("board")}На доску проекта</button></div>`);
 }
 function board(p=active().p){
   modal("Доска проекта",`<p class="sm">${esc(projects[p].name)}</p>${work.boardFor(p)}`);
 }
 function attached(id,index){
   const t=store.tasks.find(t=>t.id===id),m=t.materials[index];
   modal("Переданный макет",`<p>${esc(t.id)} · ${esc(m.title)} · v${m.rev}</p><iframe title="Макет в задаче" sandbox style="width:100%;height:43vh;border:0;background:white"></iframe><details class="trace"><summary>Файлы макета</summary>${fileList(m.files)}</details><button class="btn" data-task="${esc(id)}">Вернуться в задачу</button>`);
   $("modal").querySelector("iframe").srcdoc=m.files["index.html"].replace('<link rel="stylesheet" href="period.css">',()=>`<style>${m.files["period.css"]}</style>`);
 }
 function fileList(files){return Object.entries(files).map(([name,src])=>`<details><summary>${esc(name)}</summary><pre>${esc(src)}</pre></details>`).join("");}

 function showRunLink(){
   const c=active();
   if(!c.runId)c.runId=uid();
   save();
   modal("Поделиться запуском",`<p>${esc(c.title)}</p><label class="field"><span>Где открыть ссылку</span><select id="share-target"><option value="">Беседа и все результаты</option>${revision?`<option value="${revision}">Сразу на макете v${revision}</option>`:""}</select></label><p class="sm">Просмотр беседы и артефактов — по текущим правам в проекте.</p><label class="field"><span>Демо-ссылка для второй вкладки этого браузера</span><input type="text" id="share-url" readonly></label><div class="flex dialogfoot"><a class="btn" id="open-run" target="_blank" rel="noopener">Открыть как коллега</a>${btn("copy","Скопировать","link","btn primary")}</div>`);
   updateRunLink();
 }
 function updateRunLink(){
   const link=new URL(location.href);
   const params=new URLSearchParams({run:active().runId});
   if($("share-target").value)params.set("artifact",$("share-target").value);
   link.hash=params.toString();$("share-url").value=link.href;$("open-run").href=link.href;
 }
 async function action(id){
   const c=active();
   switch(id){
     case "rail":if(matchMedia("(max-width:640px)").matches)navOpen=!navOpen;else hiddenRail=!hiddenRail;chrome();break;
     case "theme":store.theme=store.theme==="dark"?"light":"dark";if(owner())save();chrome();break;
     case "archives":showArchive();break;
     case "archive":archiveCurrent();break;
     case "runner-info":sessionDetails(c);break;
     case "context-usage":contextDetails(c);break;
     case "context":projectContext();break;
     case "to-task":taskForm();break;
     case "share":showRunLink();break;
     case "copy":$("share-url").select();try{await navigator.clipboard.writeText($("share-url").value);notify("Ссылка скопирована.");}catch{notify("Ссылка выделена. Нажмите ⌘C или Ctrl+C.");}break;
     case "files":modal("Файлы результата",`<p>${esc(c.title)} · макет v${revision}</p>${fileList(makeFiles(c.versions[revision-1]))}`);break;
     case "board":board();break;
     case "open-preview":previewOpen=true;preview();$("previewhead").querySelector("button")?.focus();break;
     case "return-chat":previewOpen=false;editing=false;preview();document.querySelector('[data-action="open-preview"]')?.focus();break;
     case "edit":editing=!editing;preview();if(editing&&!c.note)$("canvas").querySelector("iframe").focus();break;
     case "resume-note":revision=c.note.rev;editing=true;previewOpen=true;preview();break;
     case "cancel-note":c.note=null;save();editing=false;composer();preview();break;
     case "example":{
       const n=c.note;const example={actual:"Сумма по приказам",limit:"Утверждённый лимит",available:"Ещё можно распределить",title:"Расчёт за октябрь",sources:"Выплаты по источникам",chart:"Из чего сложились выплаты"};
       $("comment").value=`Назови «${example[n.id]}»`;$("comment").dispatchEvent(new Event("input",{bubbles:true}));$("comment").focus();break;
     }
     case "dismiss":$("modal").close();break;
   }
 }
 document.addEventListener("click",e=>{
   const b=e.target.closest("button");if(!b)return;
   const d=b.dataset;
   if(d.action){void action(d.action);return;}
   if(d.mode){store.mode=d.mode;save();render();return;}
   if(d.folder){store.folded[d.folder]=!store.folded[d.folder];save();rail();document.querySelector(`[data-folder="${d.folder}"]`).focus();return;}
   if(d.newIn){startIn(d.newIn);return;}
   if(d.boardProject){board(d.boardProject);return;}
   if(d.startTask){const t=store.tasks.find(t=>t.id===d.startTask);$("modal").close();startIn(t.p,t.id);return;}
   if(d.openArchived){$("modal").close();choose(d.openArchived);return;}
   if(d.restore){restoreChat(d.restore);return;}
   if(d.chat){choose(d.chat);return;}if(d.task){taskDetail(d.task);return;}
   if(d.attached!==undefined){attached(d.in,Number(d.attached));return;}
   if(d.rev){revision=Number(d.rev);followLatest=false;editing=false;previewOpen=true;preview();return;}
   if(d.idea){const v=$("draft");v.value=v.value.trim()?v.value.trimEnd()+"\n"+d.idea:d.idea;v.dispatchEvent(new Event("input",{bubbles:true}));v.focus();}
 });
 document.addEventListener("input",e=>{
   if(e.target.id==="draft"){active().draft=e.target.value;save();if(!active().messages.length)rail();document.querySelector(".send").disabled=!e.target.value.trim();}
   if(e.target.id==="comment"){active().note.text=e.target.value;save();$("sendnote").disabled=!e.target.value.trim();}
 });
 document.addEventListener("submit",e=>{
   e.preventDefault();
   if(e.target.id==="entry"&&active().draft.trim())respond(active().draft.trim(),null);
   if(e.target.id==="note-pop"&&active().note?.text.trim())respond(active().note.text.trim(),active().note);
   if(e.target.id==="task-form")createTask();
 });
 document.addEventListener("change",e=>{
   if(e.target.id==="revisions"){revision=Number(e.target.value);followLatest=false;editing=false;preview();$("revisions").focus();}
   if(e.target.id==="share-target")updateRunLink();
   if(e.target.id==="dest"){$("titlefield").hidden=Boolean(e.target.value);$("task-title").disabled=Boolean(e.target.value);$("make-task").textContent=e.target.value?"Добавить в задачу":"Создать задачу";}
   if(e.target.id==="with-chat"||e.target.id==="with-view")$("make-task").disabled=!$("with-chat").checked&&!$("with-view")?.checked;
 });
 document.addEventListener("keydown",e=>{
   if(e.isComposing)return;
   if(e.target.id==="draft"&&e.key==="Enter"&&!e.shiftKey){e.preventDefault();if(active().draft.trim())respond(active().draft.trim(),null);}
   if(e.target.id==="comment"&&e.key==="Enter"&&(e.ctrlKey||e.metaKey)){e.preventDefault();if(active().note.text.trim())respond(active().note.text.trim(),active().note);}
   if(e.key==="Escape"&&!$("modal").open){if(editing){editing=false;preview();}else if(navOpen){navOpen=false;chrome();}}
 });
 const split=$("split");
 split.addEventListener("pointerdown",e=>{split.setPointerCapture(e.pointerId);document.body.classList.add("dragging");});
 split.addEventListener("pointermove",e=>{if(split.hasPointerCapture(e.pointerId))setWidth(e.clientX);});
 split.addEventListener("lostpointercapture",()=>{document.body.classList.remove("dragging");save();});
 split.addEventListener("keydown",e=>{if(["ArrowLeft","ArrowRight"].includes(e.key)){e.preventDefault();setWidth(store.width+(e.key==="ArrowLeft"?-12:12));save();}});

 function init(){
   if(owner()){
     const workTasks=[
       {id:"СВ-12",title:"Проверить приказы за октябрь",status:"В работе"},
       {id:"СВ-14",title:"Собрать отчёт за октябрь",status:"Подготовка"},
       {id:"СВ-16",title:"Импортировать ноябрьский реестр",status:"Бэклог"},
       {id:"СВ-17",title:"Согласовать округление выплат",status:"В работе"},
       {id:"СВ-19",title:"Исправить подписи в ведомости",status:"В работе"},
       {id:"СВ-10",title:"Проверить шаблон уведомления",status:"На ревью"},
       {id:"СВ-9",title:"Скрыть закрытые периоды",status:"Готово"}
     ];
     for(const task of workTasks){if(!store.tasks.some(t=>t.id===task.id))store.tasks.push({...task,p:"pay",materials:[]});}
     store.tasks.find(t=>t.id==="СВ-14").status="Подготовка";
     const clubTask=store.tasks.find(t=>t.id==="КК-7");if(clubTask)clubTask.status="В работе";
     revision=latest(active());render();work.bind();
     window.addEventListener("storage",e=>{
       if(e.key!==archiveKey)return;
       archived=readArchive();editing=false;render();
       if($("modal").open&&$("dialog-title").textContent==="Архив бесед")showArchive();
     });
     return;
   }
   shared=store.chats.find(c=>c.runId===run);
   const pinned=locator.get("artifact");
   if(!shared||(pinned&&(!/^\d+$/.test(pinned)||Number(pinned)<1||Number(pinned)>latest(shared)))){
     document.body.classList.add("reader");$("workspace").innerHTML='<p class="empty">Запуск или версия недоступны в этом профиле браузера. Откройте демо-ссылку во второй вкладке профиля автора. <a href="studio.html">К проектам</a></p>';return;
   }
   revision=pinned?Number(pinned):latest(shared);previewOpen=Boolean(pinned);render(true);
   window.addEventListener("storage",e=>{
     if(e.key!==storageKey||!e.newValue)return;
     const next=JSON.parse(e.newValue).chats.find(c=>c.runId===run);
     if(!next||JSON.stringify(next.messages)===JSON.stringify(shared.messages))return;
     const atEnd=$("history").scrollHeight-$("history").clientHeight-$("history").scrollTop<40;
     shared=next;if(followLatest)revision=latest(next);heading();history(atEnd);preview();
   });
 }
 init();
}

function createProjectWork({projects,currentProject,projectTasks,openNavigation}){
  // This fixture represents one observation of the three accessible demo projects.
  const jobs=[
    {id:"sv-293",project:"pay",task:"СВ-17",title:"Согласовать округление выплат",phase:"needs",kind:"run",agent:"Аналитик",activity:"Округлять каждую выплату или итог по сотруднику?",since:"10:24",host:"eu-build-03",runner:"Claude Code",spine:["done","done","active","todo"],step:"Согласование правила"},
    {id:"sv-284",project:"pay",task:"СВ-18",title:"Сверка сумм по источникам",phase:"working",kind:"run",agent:"Расчётчик",activity:"Сверяет субсидию и договор",since:"10:12",host:"eu-build-02",runner:"Codex",spine:["done","active","todo","todo"],step:"Сверка источников"},
    {id:"sv-287",project:"pay",task:"СВ-12",title:"Проверка приказов за октябрь",phase:"working",kind:"run",agent:"Ревьюер",activity:"Проверяет реквизиты приказов",since:"10:16",host:"eu-build-03",runner:"Claude Code",spine:["done","done","active","todo","todo"],step:"Проверка реквизитов"},
    {id:"sv-290",project:"pay",task:"СВ-19",title:"Исправить подписи в ведомости",phase:"human",kind:"run",owner:"Анна К.",activity:"Исправляет формулировки в ведомости",since:"10:20",host:"eu-build-02"},
    {id:"sv-278",project:"pay",task:"СВ-10",title:"Проверить шаблон уведомления",phase:"review",kind:"run",agent:"Редактор",activity:"Шаблон готов к проверке",since:"09:46",host:"eu-build-02",runner:"Claude Code"},
    {id:"sv-288",project:"pay",task:"СВ-12",title:"Проверка дат приказов",phase:"child",kind:"run",agent:"Аналитик",activity:"Сопоставляет даты с реестром",since:"10:17",host:"eu-build-02",runner:"Codex",parent:"sv-287"},
    {id:"sv-291",project:"pay",task:"СВ-14",title:"Сборка отчёта за октябрь",phase:"queued",kind:"run",agent:"Расчётчик",activity:"Ждёт свободный слот",since:"10:19",runner:"Codex"},
    {id:"req-54",project:"pay",task:"СВ-16",title:"Импорт ноябрьского реестра",phase:"queued",kind:"request",agent:"Аналитик",activity:"Ждёт свободный слот",since:"10:21",runner:"Codex"},
    {id:"kk-41",project:"club",task:"КК-7",title:"Приглашение на встречу",phase:"working",kind:"run",agent:"Редактор",activity:"Готовит текст для участников",since:"10:15",host:"eu-build-03",runner:"Claude Code",spine:["done","active","todo"],step:"Черновик приглашения"}
  ];
  const groups=[
    {key:"working",title:"Задачи в работе",zero:"Запущенных задач пока нет.",symbol:"activity"},
    {key:"queued",title:"Ждут слота",zero:"Очередь пуста.",symbol:"clock"},
    {key:"agents",title:"Работающие агенты",zero:"Сейчас агенты свободны.",symbol:"spark"}
  ];
  const esc=escapeHtml, $=id=>document.getElementById(id);
  const params=()=>new URLSearchParams(location.search);
  const subjectProject=()=>Object.hasOwn(projects,params().get("project"))?params().get("project"):currentProject();
  const page=()=>params().get("view")||(params().has("project")?"project":"chat");
  const jobById=id=>jobs.find(j=>j.id===id);
  const phases={working:["working","needs","human"],queued:["queued"],agents:["working","child"]};
  function records(p,key){return jobs.filter(j=>j.project===p&&phases[key].includes(j.phase));}
  function href(view,project,id){
    const url=new URL(location.pathname,location.href);url.searchParams.set("view",view);url.searchParams.set("project",project);
    if(id)url.searchParams.set("id",id);
    return url.pathname+url.search;
  }
  function jobHref(j){return href(j.kind,j.project,j.id);}
  function countMark(n){return `<span class="work-count">${n}</span>`;}
  const phaseTitle=j=>({queued:"В очереди",human:"Ручная доработка",needs:"Нужен ответ",review:"На ревью"})[j.phase]??"В работе";
  function railRow(j,key){
    const target=j.kind==="request"?"Заявка "+j.id:"Run "+j.id;
    const label=key==="agents"?j.agent:j.title;
    const line=key==="agents"?j.task+" · "+j.activity:key==="queued"?(j.kind==="request"?"Заявка · запуск ещё не создан":`${j.agent} · ${j.activity.toLowerCase()}`):j.owner??(j.phase==="needs"?"Нужен ответ":j.agent);
    return `<a class="work-rail-row" data-work-link href="${jobHref(j)}" title="${esc(label+" · "+line+" · "+target)}">
      <span class="work-row-first">${key==="agents"?icon("spark"):`<span class="key">${esc(j.task)}</span>`}<span class="cut">${esc(label)}</span><span class="work-arrow" aria-hidden="true">↗</span></span>
      <small class="cut">${esc(line)}</small></a>`;
  }
  function railFor(p){
    const running=records(p,"working").length,queued=records(p,"queued").length;
    return `<a class="project-overview-link" data-work-link href="${href("project",p)}" ${page()==="project"&&subjectProject()===p?'aria-current="page"':""}>${icon("activity")}<span class="work-description"><b>Работа проекта</b><small>В работе ${running} · В очереди ${queued}</small></span><span class="work-arrow">↗</span></a>`;
  }
  function returnLink(view,p,label){
    return `<a class="work-back" data-work-link href="${href(view,p)}">${icon("back")}${esc(label)}</a>`;
  }
  function flowSteps(j){
    if(!j.spine)return "";
    const current=j.spine.indexOf("active")+1;
    const label=`Шаг ${current} из ${j.spine.length} · ${j.step}`;
    return `<span class="flight-steps"><span class="flight-spine ${j.phase==="needs"?"needs":""}" aria-hidden="true">${j.spine.map(state=>`<i class="${state}"></i>`).join("")}</span><span class="flight-caption">${esc(label)}</span></span>`;
  }
  function humanSignal(j){
    if(j.phase==="human")return `<span class="work-signal manual">${icon("user")}Ручная доработка · ${esc(j.owner)}</span>`;
    if(j.phase==="needs")return `<span class="work-signal needs">${icon("chat")}Нужен ответ</span>`;
    return "";
  }
  function taskExecution(id){
    const j=jobs.find(row=>row.task===id&&!row.parent);
    if(!j)return "";
    return `<a data-work-link class="task-execution" href="${jobHref(j)}"><b>${esc(phaseTitle(j))} · ${j.kind==="request"?"Заявка":"Run"} ↗</b><span>${j.owner?esc(j.owner)+" · ":""}${esc(j.activity)}</span>${flowSteps(j)}</a>`;
  }
  const boardStages=["Бэклог","Подготовка","В производстве","На ревью","В доставке","Сбой","Готово"];
  const stageOf=t=>t.status==="В работе"?"В производстве":t.status;
  function boardColumns(p){
    const tasks=projectTasks(p);
    return boardStages.map(stage=>({stage,tasks:tasks.filter(t=>stageOf(t)===stage)})).filter(col=>col.tasks.length);
  }
  function boardCards(columns){
    if(!columns.length)return '<p class="work-empty">В этом проекте пока нет задач.</p>';
    return `<div class="kanban-grid">${columns.map(col=>`<section class="kanban-lane"><h3>${esc(col.stage)} ${countMark(col.tasks.length)}</h3>${col.tasks.map(t=>{
      return `<button type="button" class="kanban-card" data-task="${esc(t.id)}"><span class="key">${esc(t.id)}</span><span>${esc(t.title)}</span></button>`;
    }).join("")}</section>`).join("")}</div>`;
  }
  function boardPreview(p){
    return `<details class="overview-board" data-board-preview="${p}"><summary><span class="board-summary-title">${icon("board")}Доска задач</span>${icon("chev")}</summary><div class="board-content"></div></details>`;
  }
  function overviewRows(p,g){
    const rows=records(p,g.key);
    const content=rows.map(j=>{
      const isAgent=g.key==="agents";
      const title=isAgent?j.agent:j.title;
      const sub=isAgent?j.task+" · "+j.activity:g.key==="queued"?(j.kind==="request"?"Заявка принята · запуск ещё не создан":j.activity+" · запуск уже создан"):j.activity;
      const isFlight=g.key==="working";
      return `<a class="overview-row ${isAgent?"agent-row":""} ${isFlight?"flight-row":""}" data-work-link href="${jobHref(j)}">
        ${isAgent?`<span class="agent-icon">${icon("spark")}</span>`:`<span class="key">${esc(j.task)}</span>`}
        <span class="work-description"><span class="work-title-line"><b>${esc(title)}</b>${isFlight?humanSignal(j):""}</span><small>${esc(sub)}</small>${isFlight?flowSteps(j):""}</span>
        ${isAgent?"":`<time title="С ${esc(j.since)}">с ${esc(j.since)}</time>`}
        <span class="go-run">${j.kind==="request"?"Заявка":"Run"} ↗</span></a>`;
    }).join("");
    return `<section class="work-section group-${g.key}"><h2>${icon(g.symbol)}${g.title} ${countMark(rows.length)}</h2>${content||`<p class="work-empty">${g.zero}</p>`}</section>`;
  }
  function projectPage(p){
    return `<div class="work-top project-head"><div><div class="project-kicker">${icon("folder")}Работа проекта</div><h1 tabindex="-1">${esc(projects[p].name)}</h1></div>${returnLink("chat",currentProject(),"К открытой беседе")}</div>
      <div class="work-workspace"><div class="work-main">${groups.slice(0,2).map(g=>overviewRows(p,g)).join("")}</div><div class="work-side">${overviewRows(p,groups[2])}</div></div>${boardPreview(p)}`;
  }
  function executionNote(j){
    if(j.kind==="request")return `Заявка принята в ${j.since}. Run появится после резервирования запуска.`;
    if(j.phase==="queued")return `Run зарезервирован в ${j.since}. Исполнение начнётся после освобождения слота.`;
    if(j.phase==="needs")return `С ${j.since} выполнение приостановлено до ответа на вопрос.`;
    if(j.phase==="human")return `Доработка началась в ${j.since}. После возврата запустится повторная проверка.`;
    if(j.phase==="review")return `Результат передан на ревью в ${j.since}. Исполнение завершено.`;
    return `Выполняет ${j.agent} · с ${j.since}`;
  }
  function recordPage(j){
    const isRequest=j.kind==="request",queued=j.phase==="queued";
    const meta=[[isRequest?"Заявка":"Run",j.id],["Задача",j.task],...(j.owner?[["Владелец доработки",j.owner]]:[["Агент",j.agent],["Раннер",j.runner]]),...(j.host?[["Supervisor",j.host]]:[])];
    const parent=j.parent&&jobById(j.parent);
    const children=jobs.filter(x=>x.parent===j.id);
    return `<div class="work-top"><div>${returnLink("project",j.project,"К работе проекта")}<div class="work-path">${icon("folder")}${esc(projects[j.project].name)}<span> / </span>${isRequest?"Заявка":"Run"} <span class="mono">${esc(j.id)}</span></div><h1 tabindex="-1">${esc(j.title)}</h1></div></div>
      <div class="run-sheet">${humanSignal(j)||`<span class="work-state ${queued?"waiting":""}">${icon(queued?"clock":"activity")}${phaseTitle(j)}</span>`}
      <p class="step-title">${esc(j.activity)}</p><p class="step-detail">${esc(executionNote(j))}</p>${flowSteps(j)}
      <dl>${meta.map(([k,v])=>`<dt>${k}</dt><dd>${esc(v)}</dd>`).join("")}</dl>
      ${parent?`<h2>Родительский запуск</h2>${railRow(parent,"working")}`:""}${children.length?`<h2>Вложенные запуски</h2>${children.map(c=>railRow(c,"agents")).join("")}`:""}</div>`;
  }
  function show(){
    const p=subjectProject(),view=page(),area=$("work-view");
    const visible=view!=="chat";
    area.hidden=!visible;area.parentElement.classList.toggle("viewing-work",visible);
    if(!visible){area.replaceChildren();return;}
    if(view==="project"){area.innerHTML=projectPage(p);return;}
    const j=jobById(params().get("id"));
    area.innerHTML=j&&j.project===p&&j.kind===view?recordPage(j):`<div class="work-top"><div><h1 tabindex="-1">Запуск не найден</h1>${returnLink("project",p,"К работе проекта")}</div></div>`;
  }
  function open(target){
    if(location.pathname+location.search!==target)window.history.pushState(null,"",target);
    openNavigation(subjectProject());show();
    $("work-view").querySelector("h1")?.focus({preventScroll:true});
  }
  function backToChat(p){
    if(page()!=="chat"||params().has("project")&&subjectProject()!==p)window.history.pushState(null,"",href("chat",p));
    show();
  }
  function bind(){
    document.addEventListener("click",e=>{
      const a=e.target.closest("a[data-work-link]");
      if(!a||e.defaultPrevented||e.metaKey||e.ctrlKey||e.shiftKey||e.altKey||e.button!==0)return;
      e.preventDefault();if($("modal").open)$("modal").close();open(a.getAttribute("href"));
    });
    document.addEventListener("toggle",e=>{
      if(e.target.matches?.("details[data-board-preview]")&&e.target.isConnected){
        const details=e.target,content=details.querySelector(".board-content");
        if(details.open&&!content.hasChildNodes()){
          content.textContent="Загрузка доски…";
          requestAnimationFrame(()=>{
            if(!details.isConnected)return;
            if(!details.open){content.replaceChildren();return;}
            content.innerHTML=boardCards(boardColumns(details.dataset.boardPreview));
          });
        }
      }
    },true);
    window.addEventListener("popstate",()=>{openNavigation(subjectProject());show();});
    if(params().has("project"))openNavigation(subjectProject());
    show();
  }
  return {isChat:()=>page()==="chat",railFor,show,backToChat,bind,taskExecution,boardFor:p=>boardCards(boardColumns(p))};
}

function conversationRuntime(c){
 const codex={runner:"Codex · codex-sol",model:"GPT-5.4",effort:"Высокое"};
 const claude={runner:"Claude Code · claude-team",model:"Sonnet",effort:"Среднее"};
 const defaults=c.p==="club"?claude:codex;
 const samples={period:{used:41600,size:128000,time:"10:14"},import:{used:94720,size:128000,time:"09:54"},books:{used:174000,size:200000,time:"09:38",compacting:true}};
 return {...defaults,usage:samples[c.id]??null,started:c.messages.length>0};
}

studio();
