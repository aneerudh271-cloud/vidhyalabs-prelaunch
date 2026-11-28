/* Barcode drawing for shop labels. EAN-13 (the in-store codes we generate and most packs) and Code 128 (anything else).
   VLBarcode.svg(code, { height, scale }) returns an SVG string. No libraries, works offline. */
(function (g) {
  var L = ['0001101', '0011001', '0010011', '0111101', '0100011', '0110001', '0101111', '0111011', '0110111', '0001011'];
  var G = ['0100111', '0110011', '0011011', '0100001', '0011101', '0111001', '0000101', '0010001', '0001001', '0010111'];
  var R = ['1110010', '1100110', '1101100', '1000010', '1011100', '1001110', '1010000', '1000100', '1001000', '1110100'];
  var PAR = ['LLLLLL', 'LLGLGG', 'LLGGLG', 'LLGGGL', 'LGLLGG', 'LGGLLG', 'LGGGLL', 'LGLGLG', 'LGLGGL', 'LGGLGL'];
  var C128 = '212222 222122 222221 121223 121322 131222 122213 122312 132212 221213 221312 231212 112232 122132 122231 113222 123122 123221 223211 221132 221231 213212 223112 312131 311222 321122 321221 312212 322112 322211 212123 212321 232121 111323 131123 131321 112313 132113 132311 211313 231113 231311 112133 112331 132131 113123 113321 133121 313121 211331 231131 213113 213311 213131 311123 311321 331121 312113 312311 332111 314111 221411 431111 111224 111422 121124 121421 141122 141221 112214 112412 122114 122411 142112 142211 241211 221114 413111 241112 134111 111242 121142 121241 114212 124112 124211 411212 421112 421211 212141 214121 412121 111143 111341 131141 114113 114311 411113 411311 113141 114131 311141 411131 211412 211214 211232 2331112'.split(' ');

  function ean13Ok(c) {
    if (!/^\d{13}$/.test(c)) return false;
    var t = 0; for (var i = 0; i < 12; i++) t += +c[i] * (i % 2 ? 3 : 1);
    return String((10 - t % 10) % 10) === c[12];
  }
  function ean13Bits(c) {
    var p = PAR[+c[0]], b = '101';
    for (var i = 1; i <= 6; i++) b += (p[i - 1] === 'L' ? L : G)[+c[i]];
    b += '01010';
    for (var j = 7; j <= 12; j++) b += R[+c[j]];
    return b + '101';
  }
  function c128Bits(s) {                       // Code 128 set B (printable ASCII)
    var codes = [104], sum = 104;
    for (var i = 0; i < s.length; i++) { var v = s.charCodeAt(i) - 32; if (v < 0 || v > 94) v = 0; codes.push(v); sum += v * (i + 1); }
    codes.push(sum % 103); codes.push(106);
    var bits = '', bar = true;
    codes.forEach(function (cv) { C128[cv].split('').forEach(function (w) { bits += (bar ? '1' : '0').repeat(+w); bar = !bar; }); bar = true; });
    return bits;
  }
  function esc(t) { return String(t).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }

  function svg(code, o) {
    o = o || {}; code = String(code || '');
    var ean = ean13Ok(code), bits = ean ? ean13Bits(code) : c128Bits(code);
    var quiet = ean ? 11 : 10, scale = o.scale || 2, h = o.height || 60, W = (bits.length + quiet * 2) * scale, rects = '', i = 0;
    while (i < bits.length) {
      if (bits[i] === '1') { var j = i; while (j < bits.length && bits[j] === '1') j++; rects += '<rect x="' + (quiet + i) * scale + '" y="0" width="' + (j - i) * scale + '" height="' + h + '"/>'; i = j; } else i++;
    }
    var text = '<text x="' + W / 2 + '" y="' + (h + 16) + '" text-anchor="middle" font-family="monospace" font-size="14" fill="#000">' + esc(ean ? code.replace(/^(\d)(\d{6})(\d{6})$/, '$1 $2 $3') : code) + '</text>';
    return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + W + ' ' + (h + 22) + '" width="' + W + '" height="' + (h + 22) + '" role="img" aria-label="Barcode ' + esc(code) + '"><rect width="100%" height="100%" fill="#fff"/><g fill="#000">' + rects + '</g>' + text + '</svg>';
  }
  g.VLBarcode = { svg: svg, ean13Ok: ean13Ok };
  if (typeof module !== 'undefined') module.exports = g.VLBarcode;
})(typeof window !== 'undefined' ? window : globalThis);
