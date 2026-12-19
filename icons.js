/* くらしログ アイコン（太めの線 + 蛍光イエローのワンポイント）。ic("名前", サイズ) で SVG 文字列を返す。
   線の色は文字色（currentColor）、ワンポイントは --yellow。 */
(function (root) {
  var Y = "var(--yellow,#e6ff3d)";
  var P = {
    camera:  '<path d="M4 8h3l1.6-2.4h6.8L17 8h3a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1z"/><circle cx="12" cy="13" r="3.6" fill="' + Y + '"/>',
    pencil:  '<path d="M4 20l1-4.5L16.5 4a1.8 1.8 0 0 1 2.5 0l1 1a1.8 1.8 0 0 1 0 2.5L8.5 19z" fill="' + Y + '"/><path d="M14.5 6l3.5 3.5"/>',
    plus:    '<path d="M12 5v14M5 12h14"/>',
    calendar:'<rect x="3.5" y="5" width="17" height="15" rx="3"/><path d="M3.5 10h17M8 3v4M16 3v4"/><circle cx="12" cy="15" r="1.8" fill="' + Y + '"/>',
    card:    '<rect x="3" y="6" width="18" height="13" rx="3"/><path d="M3 10.5h18"/><path d="M6.5 15h4" stroke="' + Y + '" stroke-width="3"/>',
    inbox:   '<path d="M4 13.5 6.5 5h11L20 13.5V19a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1z"/><path d="M4 13.5h4.5l1 2.5h5l1-2.5H20"/><path d="M12 3v6m-2.5-2.5L12 9l2.5-2.5" stroke="' + Y + '"/>',
    trash:   '<path d="M5 7h14M9 7V4.5h6V7M7 7l.8 12.5h8.4L17 7"/><path d="M10 11v5M14 11v5"/>',
    pig:     '<ellipse cx="11.5" cy="13" rx="7.5" ry="5.5"/><path d="M7 8.5 6 5l3.5 2"/><circle cx="16.5" cy="12" r=".9" fill="currentColor"/><path d="M19 13.5q2 .3 2-1.5M8 18.5v2M14.5 18.5v2"/><circle cx="14" cy="7" r="2.2" fill="' + Y + '"/>',
    plane:   '<path d="M3 13.5 21 4l-5 16-4.5-6.5z" fill="' + Y + '"/><path d="M11.5 13.5 21 4"/>',
    home:    '<path d="M4 11 12 4l8 7v8a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1z"/><path d="M10 20v-5h4v5" fill="' + Y + '"/>',
    gift:    '<rect x="4" y="9" width="16" height="11" rx="2"/><path d="M3 9h18v3H3zM12 9v11"/><path d="M12 9c-1-3-5-3.5-5-1.2C7 9 9 9 12 9zm0 0c1-3 5-3.5 5-1.2C17 9 15 9 12 9z" fill="' + Y + '"/>',
    car:     '<path d="M4 15v-3l2-5h12l2 5v3z"/><path d="M4 12h16"/><circle cx="8" cy="16.5" r="1.8" fill="' + Y + '"/><circle cx="16" cy="16.5" r="1.8" fill="' + Y + '"/>',
    laptop:  '<rect x="5" y="5" width="14" height="10" rx="1.5"/><path d="M2.5 19h19l-2-4h-15z" fill="' + Y + '"/>',
    cap:     '<path d="M2 9 12 4l10 5-10 5z" fill="' + Y + '"/><path d="M6 11.5V16c0 1.5 3 3 6 3s6-1.5 6-3v-4.5M22 9v6"/>',
    shield:  '<path d="M12 3 5 6v5c0 4.5 3 8 7 10 4-2 7-5.5 7-10V6z" fill="' + Y + '"/><path d="M9 12l2.2 2.2L15.5 10"/>',
    phone:   '<rect x="7" y="3" width="10" height="18" rx="2.5"/><path d="M10.5 18h3" stroke="' + Y + '" stroke-width="3"/>',
    bulb:    '<path d="M9 17h6M10 20h4M12 3a6 6 0 0 0-3.5 10.8c.6.5 1 1.2 1 2h5c0-.8.4-1.5 1-2A6 6 0 0 0 12 3z" fill="' + Y + '"/>',
    doc:     '<path d="M6 3.5h8l4 4V20a.5.5 0 0 1-.5.5h-11A.5.5 0 0 1 6 20z"/><path d="M14 3.5v4h4M9 12h6M9 15.5h6" /><circle cx="9" cy="8.5" r="1" fill="' + Y + '"/>',
    gear:    '<circle cx="12" cy="12" r="3" fill="' + Y + '"/><path d="M12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.1 2.1M16.3 16.3l2.1 2.1M18.4 5.6l-2.1 2.1M7.7 16.3l-2.1 2.1"/>'
  };
  // 目的別貯金などで使う「アイコン名の候補」
  var POT = ["pig", "plane", "home", "gift", "car", "laptop", "cap", "shield"];
  function ic(name, size, extra) {
    var p = P[name] || P.doc;
    size = size || 22;
    return '<svg class="ic-svg" viewBox="0 0 24 24" width="' + size + '" height="' + size + '" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"' + (extra ? " " + extra : "") + ">" + p + "</svg>";
  }
  root.Icons = { ic: ic, names: Object.keys(P), POT: POT };
  root.ic = ic;
})(typeof window !== "undefined" ? window : globalThis);
