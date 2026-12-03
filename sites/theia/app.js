/* Theia landing. No network, no storage of anything but nothing: language lives in the URL. */
(function () {
  'use strict';
  var doc = document, root = doc.documentElement;
  var $ = function (s, r) { return (r || doc).querySelector(s); };
  var $$ = function (s, r) { return Array.prototype.slice.call((r || doc).querySelectorAll(s)); };

  /* ---------- language: Korean is in the HTML, English in data-en ---------- */
  var META = {
    ko: { title: doc.title, desc: $('meta[name=description]').content },
    en: { title: 'Theia — the video editing room that lives on your Mac',
          desc: 'Theia is a video editing room that runs only on your Mac. 36 editing tools shared by the UI, CLI and MCP. Upload and going public are confirmed by you.' }
  };
  var nodes = $$('[data-en]').map(function (el) { return { el: el, ko: el.innerHTML, en: el.getAttribute('data-en') }; });
  var arias = $$('[data-en-aria]').map(function (el) { return { el: el, ko: el.getAttribute('aria-label'), en: el.getAttribute('data-en-aria') }; });
  var alts = $$('[data-en-alt]').map(function (el) { return { el: el, ko: el.alt, en: el.getAttribute('data-en-alt') }; });
  var lang = /(?:^|[?&])lang=en(?:&|$)/.test(location.search) ? 'en' : 'ko';
  var langBtn = $('#lang');

  /* ---------- composer demo ---------- */
  var ROLES = ['cut', 'audio', 'caption', 'motion', 'color', 'translate'];
  var NAMES = { ko: { cut: '컷', audio: '음성', caption: '자막', motion: '모션', color: '색', translate: '번역' },
                en: { cut: 'Cut', audio: 'Audio', caption: 'Captions', motion: 'Motion', color: 'Colour', translate: 'Translate' } };
  var KEYS = {
    cut: /컷|자르|잘라|쳐내|걷어|무음|줄여|짧게|\bcuts?\b|trim|silence|shorten|tighten|dead air/i,
    audio: /소리|음량|음성|오디오|노이즈|잡음|음악|목소리|audio|loud|noise|volume|sound|music|voice|level/i,
    caption: /자막|caption|subtitle/i,
    motion: /타이틀|제목|그래픽|모션|챕터|하단|title|graphic|motion|chapter|lower.third/i,
    color: /색|톤|그레이딩|따뜻|colou?r|grade|warm|look\b/i,
    translate: /번역|영어|일본어|translat|english|japanese|spanish/i
  };
  var EX = {
    ko: ['무음을 걷어내고 자막을 달아 줘', '목소리 음량을 맞추고 색을 따뜻하게', '타이틀을 넣고 영어로 번역해 줘', '전부 다듬어 줘: 컷, 음성, 자막, 타이틀, 색, 영어 번역'],
    en: ['Cut the silence and add captions', 'Level the voice and warm up the colour', 'Add a title and translate to English', 'Polish everything: cut, audio, captions, title, colour, English translation']
  };
  var PLAN = {
    ko: { claude: '이미 로그인한 Claude CLI로, 내 Claude 플랜을 씁니다.', gpt: '이미 로그인한 ChatGPT CLI로, 내 ChatGPT 플랜을 씁니다.', local: '이 Mac의 로컬 모델을 씁니다.' },
    en: { claude: 'Uses your Claude plan, through the CLI you already signed in to.', gpt: 'Uses your ChatGPT plan, through the CLI you already signed in to.', local: 'Uses a local model on this Mac.' }
  };
  var T = {
    ko: { none: '맞는 담당이 없습니다. 예시를 골라 보세요.', to: '담당: ', idle: '요청을 쓰거나 담당을 고르세요', len: '길이 ' },
    en: { none: 'No matching role. Try an example.', to: 'Routed to: ', idle: 'Type a request or pick roles', len: 'Length ' }
  };
  var prompt = $('#prompt'), tl = $('#tl'), live = $('#live'), exBox = $('#examples');
  var roleBtns = $$('#roles button'), provBtns = $$('#providers button');
  var active = {}, provider = 'claude';

  function wave() {
    var svg = $('#wave'), ns = 'http://www.w3.org/2000/svg', seed = 7, on = !!active.audio;
    while (svg.firstChild) svg.removeChild(svg.firstChild);
    for (var i = 0; i < 150; i++) {
      seed = (seed * 9301 + 49297) % 233280;
      var r = seed / 233280, env = 0.25 + 0.75 * Math.abs(Math.sin(i / 11)) * (i > 95 && i < 112 ? 0.15 : 1);
      var h = on ? 9 + r * 7 : 2 + r * 20 * env;
      var rect = doc.createElementNS(ns, 'rect');
      rect.setAttribute('x', i * 4 + 0.5); rect.setAttribute('width', 2.4); rect.setAttribute('rx', 1);
      rect.setAttribute('y', 14 - h / 2); rect.setAttribute('height', h);
      svg.appendChild(rect);
    }
  }
  function paint(announce) {
    var on = ROLES.filter(function (r) { return active[r]; });
    ROLES.forEach(function (r) { tl.classList.toggle('on-' + r, !!active[r]); });
    roleBtns.forEach(function (b) { b.setAttribute('aria-pressed', String(!!active[b.dataset.r])); });
    wave();
    $('#tl-len').textContent = T[lang].len + (active.cut ? '0:16.5' : '0:21');
    var names = on.map(function (r) { return NAMES[lang][r]; }).join(' · ');
    $('#tl-what').textContent = on.length ? names : T[lang].idle;
    if (announce) live.textContent = on.length ? T[lang].to + names : T[lang].none;
  }
  function route(announce) {
    var text = prompt.value; active = {};
    ROLES.forEach(function (r) { if (KEYS[r].test(text)) active[r] = true; });
    paint(announce);
  }
  function examples() {
    while (exBox.firstChild) exBox.removeChild(exBox.firstChild);
    EX[lang].forEach(function (t) {
      var b = doc.createElement('button'); b.type = 'button'; b.textContent = t;
      b.addEventListener('click', function () { prompt.value = t; route(true); });
      exBox.appendChild(b);
    });
  }
  function plan() { $('#plan-note').textContent = PLAN[lang][provider]; }
  function pick(btn, focus) {
    provider = btn.dataset.p;
    provBtns.forEach(function (b) { var s = b === btn; b.setAttribute('aria-checked', String(s)); b.tabIndex = s ? 0 : -1; });
    if (focus) btn.focus();
    plan();
  }

  prompt.addEventListener('input', function () { route(false); });
  prompt.addEventListener('keydown', function (e) { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) route(true); });
  $('#go').addEventListener('click', function () { if (prompt.value.trim()) route(true); else paint(true); });
  roleBtns.forEach(function (b) { b.addEventListener('click', function () { active[b.dataset.r] = !active[b.dataset.r]; paint(true); }); });
  provBtns.forEach(function (b, i) {
    b.addEventListener('click', function () { pick(b, false); });
    b.addEventListener('keydown', function (e) {
      var d = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
      if (!d) return; e.preventDefault(); pick(provBtns[(i + d + provBtns.length) % provBtns.length], true);
    });
  });

  function setLang(next, initial) {
    var wasExample = EX[lang].indexOf(prompt.value);
    lang = next; root.lang = lang;
    nodes.forEach(function (n) { n.el.innerHTML = n[lang]; });
    arias.forEach(function (n) { n.el.setAttribute('aria-label', n[lang]); });
    alts.forEach(function (n) { n.el.alt = n[lang]; });
    doc.title = META[lang].title; $('meta[name=description]').content = META[lang].desc;
    langBtn.textContent = lang === 'ko' ? 'EN' : '한국어';
    langBtn.lang = lang === 'ko' ? 'en' : 'ko';
    langBtn.setAttribute('aria-label', lang === 'ko' ? 'Switch to English' : '한국어로 보기');
    examples(); plan();
    if (initial || wasExample > -1) prompt.value = EX[lang][initial ? 0 : wasExample];
    route(false);
    if (!initial) {
      try {
        var u = new URL(location.href);
        if (lang === 'en') u.searchParams.set('lang', 'en'); else u.searchParams.delete('lang');
        history.replaceState(null, '', u);
      } catch (e) { /* file:// or old browser: keep going */ }
    }
  }
  langBtn.addEventListener('click', function () { setLang(lang === 'ko' ? 'en' : 'ko', false); });
  setLang(lang, true);
})();
