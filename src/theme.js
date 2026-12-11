// 화면 모드(다크/미디엄/라이트): 그리기 전에 적용해 깜빡임 방지. 선택은 이 브라우저(localStorage)에만 저장
(function () {
  var t = 'dark';
  try { t = localStorage.getItem('img2dxf-theme') || 'dark'; } catch (e) {}
  if (t !== 'dark' && t !== 'medium' && t !== 'light') t = 'dark';
  document.documentElement.setAttribute('data-theme', t);
  window.setAppTheme = function (n) {
    document.documentElement.setAttribute('data-theme', n);
    try { localStorage.setItem('img2dxf-theme', n); } catch (e) {}
    window.dispatchEvent(new CustomEvent('themechange', { detail: n }));
  };
})();
