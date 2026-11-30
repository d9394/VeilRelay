/* ============================================================
   VeilRelay · public/js/icons.js —— 线性图标集（零依赖）
   用法：VeilIcons.get('sun', 18) → '<svg …>'
   规则：24×24 viewBox，stroke=currentColor，1.6 线宽，圆角端点。
   ============================================================ */
(function () {
  'use strict';

  var P = {
    shield: '<path d="M12 3.2 19 6v5.1c0 4.6-2.9 7.9-7 9.7-4.1-1.8-7-5.1-7-9.7V6z"/><path d="m9.2 11.8 2 2 3.8-4.2"/>',
    menu: '<path d="M4 7h16M4 12h16M4 17h16"/>',
    x: '<path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/>',
    sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M2 12h2M20 12h2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M19.1 4.9l-1.4 1.4M6.3 17.7l-1.4 1.4"/>',
    moon: '<path d="M20.5 14.6A8.5 8.5 0 0 1 9.4 3.5a7.5 7.5 0 1 0 11.1 11.1z"/>',
    arrowRight: '<path d="M4 12h15M13 6l6 6-6 6"/>',
    arrowUpRight: '<path d="M7 17 17 7M8 7h9v9"/>',
    copy: '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M15 5.5A1.5 1.5 0 0 0 13.5 4H5.5A1.5 1.5 0 0 0 4 5.5v8A1.5 1.5 0 0 0 5.5 15"/>',
    check: '<path d="m5 12.5 4.6 4.6L19 7"/>',
    trash: '<path d="M4 7h16M9.5 7V4.8h5V7M6.5 7l.9 12.2h9.2L17.5 7"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    key: '<circle cx="8" cy="12" r="3.4"/><path d="M11.4 12H20M17 12v3.2M14.2 12v2.4"/>',
    chart: '<path d="M4 20V4"/><path d="M8 17v-5M12.5 17V8M17 17v-7M21 17v-3"/>',
    user: '<circle cx="12" cy="8.2" r="3.6"/><path d="M5 20a7 7 0 0 1 14 0"/>',
    book: '<path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H20v18H6.5A2.5 2.5 0 0 1 4 18.5z"/><path d="M4 17.5h16"/>',
    play: '<path d="M8 5.5 18.5 12 8 18.5z"/>',
    logout: '<path d="M14 12H4M8.5 8 4.5 12l4 4"/><path d="M11 4h7a1.5 1.5 0 0 1 1.5 1.5v13A1.5 1.5 0 0 1 18 20h-7"/>',
    refresh: '<path d="M20 12a8 8 0 0 1-13.6 5.7L4 15.5"/><path d="M4 12a8 8 0 0 1 13.6-5.7L20 8.5"/><path d="M4 20v-4.5h4.5M20 4v4.5h-4.5"/>',
    settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.6 1.6 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.6 1.6 0 0 0-2.7 1.1V21a2 2 0 1 1-4 0v-.1A1.6 1.6 0 0 0 7.5 19.4a1.6 1.6 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.6 1.6 0 0 0 .3-1.8 1.6 1.6 0 0 0-1.5-1H1.5a2 2 0 1 1 0-4h.1A1.6 1.6 0 0 0 3.1 8.5a1.6 1.6 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.6 1.6 0 0 0 1.8.3H7.5A1.6 1.6 0 0 0 8.6 2.7V2.5a2 2 0 1 1 4 0v.1a1.6 1.6 0 0 0 1 1.5 1.6 1.6 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.6 1.6 0 0 0-.3 1.8v.1a1.6 1.6 0 0 0 1.5 1h.1a2 2 0 1 1 0 4h-.1a1.6 1.6 0 0 0-1.5 1z"/>',
    chevronDown: '<path d="m6 9.5 6 6 6-6"/>',
    chevronRight: '<path d="m9.5 6 6 6-6 6"/>',
    external: '<path d="M14 4h6v6M20 4l-8.5 8.5"/><path d="M18 14.5V19a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h4.5"/>',
    alert: '<path d="M12 4 21 19.5H3z"/><path d="M12 10v4.2M12 17.2v.1"/>',
    loader: '<path d="M12 3a9 9 0 1 0 9 9" opacity=".9"/>',
    search: '<circle cx="11" cy="11" r="6.5"/><path d="m16 16 4.5 4.5"/>',
    zap: '<path d="M13.2 3 5 13.4h6L10.8 21 19 10.6h-6z"/>',
    globe: '<circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5c2.4 2.4 3.6 5.3 3.6 8.5S14.4 19.1 12 20.5c-2.4-1.4-3.6-5.3-3.6-8.5S9.6 5.9 12 3.5z"/>',
    terminal: '<rect x="3" y="4.5" width="18" height="15" rx="2"/><path d="m7.5 10 2.5 2.5-2.5 2.5M12.5 15h4"/>',
    lock: '<rect x="4.5" y="10.5" width="15" height="9.5" rx="2"/><path d="M8 10.5V8a4 4 0 0 1 8 0v2.5"/>',
    eye: '<path d="M2.5 12S6 6 12 6s9.5 6 9.5 6-3.5 6-9.5 6-9.5-6-9.5-6z"/><circle cx="12" cy="12" r="2.8"/>',
    eyeOff: '<path d="M4 4l16 16"/><path d="M9.9 5.2A9.6 9.6 0 0 1 12 5c6 0 9.5 6 9.5 6a17 17 0 0 1-3 3.5M6.3 7.8A16.6 16.6 0 0 0 2.5 11s3.5 6 9.5 6a9 9 0 0 0 4.3-1"/>',
    spark: '<path d="M12 3.5 13.6 9l5.4 1.7-5.4 1.7L12 18l-1.6-5.6L5 10.7 10.4 9z"/>',
    download: '<path d="M12 4v11M7.5 10.5 12 15l4.5-4.5"/><path d="M4.5 19.5h15"/>',
    clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
    coins: '<ellipse cx="9" cy="7" rx="5.5" ry="2.6"/><path d="M3.5 7v4c0 1.4 2.5 2.6 5.5 2.6s5.5-1.2 5.5-2.6V7"/><path d="M14.5 11.4c2.9.2 5 1.4 5 2.6v4c0 1.4-2.5 2.6-5.5 2.6"/><path d="M3.5 11v4c0 1.4 2.5 2.6 5.5 2.6"/>',
    ticket: '<path d="M3.5 9.5V6.5h17v3a2.5 2.5 0 0 0 0 5v3h-17v-3a2.5 2.5 0 0 0 0-5z"/><path d="M14 6.5v11" stroke-dasharray="2 2.4"/>',
    users: '<circle cx="9" cy="8.5" r="3.2"/><path d="M3 19.5a6 6 0 0 1 12 0"/><path d="M16 5.6a3.2 3.2 0 0 1 0 5.8M17.2 14.4a5.4 5.4 0 0 1 3.8 5.1"/>',
    sliders: '<path d="M4 7h9M17 7h3M4 17h3M11 17h9"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="17" r="2"/>',
    code: '<path d="m8.5 8-4 4 4 4M15.5 16l4-4-4-4"/>',
    more: '<circle cx="6" cy="12" r="1.2"/><circle cx="12" cy="12" r="1.2"/><circle cx="18" cy="12" r="1.2"/>',
    file: '<path d="M13.5 3.5H7A1.5 1.5 0 0 0 5.5 5v14A1.5 1.5 0 0 0 7 20.5h10a1.5 1.5 0 0 0 1.5-1.5V8.5z"/><path d="M13.5 3.5V8.5h5"/>',
    shieldCheck: '<path d="M12 3.2 19 6v5.1c0 4.6-2.9 7.9-7 9.7-4.1-1.8-7-5.1-7-9.7V6z"/><path d="m8.8 12 2.3 2.3 4.2-4.6"/>',
    inbox: '<path d="M4 13.5h4l1.5 2.5h5l1.5-2.5h4"/><path d="M6.5 4.5h11L21 13.5v5a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 18.5v-5z"/>',
    globe2: '<circle cx="12" cy="12" r="8.5"/><path d="M4 9.5h16M4 14.5h16"/>',
    wifi: '<path d="M3.5 9a13 13 0 0 1 17 0M6.5 12.3a8.5 8.5 0 0 1 11 0M9.5 15.6a4 4 0 0 1 5 0"/><circle cx="12" cy="19" r="1"/>'
  };

  var ALIAS = {
    home: 'shield', dashboard: 'chart', keys: 'key', admin: 'sliders', docs: 'book',
    playground: 'play', close: 'x', minus: 'x', loader2: 'loader'
  };

  function get(name, size) {
    var d = P[name] || P[ALIAS[name] || ''] || P.spark;
    var s = Number(size) > 0 ? Number(size) : 18;
    return '<svg class="ic" width="' + s + '" height="' + s + '" viewBox="0 0 24 24" fill="none" ' +
      'stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" ' +
      'aria-hidden="true" focusable="false">' + d + '</svg>';
  }

  function brand(size) {
    var s = Number(size) > 0 ? Number(size) : 22;
    return '<svg class="ic" width="' + s + '" height="' + s + '" viewBox="0 0 24 24" fill="none" ' +
      'stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" ' +
      'aria-hidden="true" focusable="false"><path d="M12 2.6 20 6v5.6c0 5-3.3 8.6-8 10.4-4.7-1.8-8-5.4-8-10.4V6z"/>' +
      '<path d="M8.6 12.2 11 14.6l4.6-5"/></svg>';
  }

  window.VeilIcons = { get: get, brand: brand, names: Object.keys(P) };
})();